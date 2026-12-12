package mdns

import (
	"bytes"
	"errors"
	"log"
	"net"
	"strings"
	"testing"
)

type mockRegistrar struct {
	shutdownCalled bool
}

func (m *mockRegistrar) Shutdown() {
	m.shutdownCalled = true
}

func TestNew(t *testing.T) {
	b := New("myhost", 8080)
	if b.Hostname() != "myhost" {
		t.Errorf("expected hostname myhost, got %s", b.Hostname())
	}
	if b.LocalName() != "myhost.local" {
		t.Errorf("expected local name myhost.local, got %s", b.LocalName())
	}
}

func TestNew_EmptyHostname(t *testing.T) {
	b := New("", 8080)
	if b.Hostname() == "" {
		t.Errorf("expected non-empty default hostname")
	}
}

func TestBroadcaster_MockStartStop(t *testing.T) {
	mockReg := &mockRegistrar{}
	mockRegisterFunc := func(instance, service, domain string, port int, text []string, ifaces []net.Interface) (Registrar, error) {
		if instance != "Beam — testbeam" {
			t.Errorf("unexpected instance name: %s", instance)
		}
		if service != ServiceType {
			t.Errorf("unexpected service type: %s", service)
		}
		if domain != Domain {
			t.Errorf("unexpected domain: %s", domain)
		}
		if port != 9090 {
			t.Errorf("expected port 9090, got %d", port)
		}
		if ifaces == nil {
			t.Errorf("expected non-nil active interfaces slice, got nil")
		}
		if len(ifaces) != 1 || ifaces[0].Name != "eth0" {
			t.Errorf("expected [eth0], got %v", ifaces)
		}
		return mockReg, nil
	}

	b := NewWithRegister("testbeam", 9090, mockRegisterFunc)
	b.ifacesFunc = func() ([]net.Interface, error) {
		return []net.Interface{
			{Name: "eth0", Flags: net.FlagUp | net.FlagMulticast},
		}, nil
	}
	b.addrsFunc = func(iface net.Interface) ([]net.Addr, error) {
		return []net.Addr{
			&net.IPNet{IP: net.ParseIP("192.168.1.10"), Mask: net.CIDRMask(24, 32)},
		}, nil
	}
	err := b.Start()
	if err != nil {
		t.Fatalf("unexpected error starting broadcaster: %v", err)
	}

	b.Stop()
	if !mockReg.shutdownCalled {
		t.Errorf("expected Shutdown() to be called on registrar")
	}
}

func TestBroadcaster_NoActiveInterfaces(t *testing.T) {
	b := NewWithRegister("testbeam", 9090, func(instance, service, domain string, port int, text []string, ifaces []net.Interface) (Registrar, error) {
		return &mockRegistrar{}, nil
	})
	b.ifacesProvider = func() ([]net.Interface, error) {
		return nil, errors.New("no active multicast network interfaces found")
	}

	err := b.Start()
	if err == nil {
		t.Fatalf("expected Start() to fail when no active interfaces exist")
	}
}

func TestFilterInterfaces(t *testing.T) {
	lo := net.Interface{Name: "lo", Flags: net.FlagUp | net.FlagLoopback | net.FlagMulticast}
	downIface := net.Interface{Name: "eth0", Flags: net.FlagMulticast} // not UP
	noMulticast := net.Interface{Name: "eth1", Flags: net.FlagUp}      // no multicast
	noAddrs := net.Interface{Name: "eth2", Flags: net.FlagUp | net.FlagMulticast}
	validIface := net.Interface{Name: "eth3", Flags: net.FlagUp | net.FlagMulticast}

	getAddrs := func(iface net.Interface) ([]net.Addr, error) {
		switch iface.Name {
		case "lo":
			return []net.Addr{&net.IPNet{IP: net.ParseIP("127.0.0.1")}}, nil
		case "eth0":
			return []net.Addr{&net.IPNet{IP: net.ParseIP("192.168.1.10")}}, nil
		case "eth1":
			return []net.Addr{&net.IPNet{IP: net.ParseIP("192.168.1.11")}}, nil
		case "eth2":
			return nil, nil
		case "eth3":
			return []net.Addr{&net.IPNet{IP: net.ParseIP("192.168.1.13")}}, nil
		default:
			return nil, errors.New("unknown interface")
		}
	}

	ifaces := []net.Interface{lo, downIface, noMulticast, noAddrs, validIface}
	filtered, err := filterInterfaces(ifaces, getAddrs)
	if err != nil {
		t.Fatalf("unexpected error filtering interfaces: %v", err)
	}

	if len(filtered) != 1 {
		t.Fatalf("expected 1 filtered interface, got %d", len(filtered))
	}
	if filtered[0].Name != "eth3" {
		t.Fatalf("expected eth3, got %s", filtered[0].Name)
	}
}

func TestFilterInterfaces_NoActiveInterfaces(t *testing.T) {
	lo := net.Interface{Name: "lo", Flags: net.FlagUp | net.FlagLoopback | net.FlagMulticast}
	getAddrs := func(iface net.Interface) ([]net.Addr, error) {
		return []net.Addr{&net.IPNet{IP: net.ParseIP("127.0.0.1")}}, nil
	}

	_, err := filterInterfaces([]net.Interface{lo}, getAddrs)
	if err == nil {
		t.Fatalf("expected error when no active interfaces exist, got nil")
	}
}

func TestBroadcaster_MockRegisterError(t *testing.T) {
	expectedErr := errors.New("registration failed")
	mockRegisterFunc := func(instance, service, domain string, port int, text []string, ifaces []net.Interface) (Registrar, error) {
		return nil, expectedErr
	}

	b := NewWithRegister("failbeam", 8080, mockRegisterFunc)
	b.ifacesFunc = func() ([]net.Interface, error) {
		return []net.Interface{
			{Index: 1, Name: "eth0", Flags: net.FlagUp | net.FlagMulticast},
		}, nil
	}
	b.addrsFunc = func(iface net.Interface) ([]net.Addr, error) {
		return []net.Addr{
			&net.IPNet{IP: net.ParseIP("192.168.1.10"), Mask: net.CIDRMask(24, 32)},
		}, nil
	}

	err := b.Start()
	if err == nil {
		t.Fatalf("expected error on start, got nil")
	}
}

func TestBroadcaster_InterfaceFiltering(t *testing.T) {
	mockReg := &mockRegistrar{}
	var receivedIfaces []net.Interface

	mockRegisterFunc := func(instance, service, domain string, port int, text []string, ifaces []net.Interface) (Registrar, error) {
		receivedIfaces = ifaces
		return mockReg, nil
	}

	mockInterfacesFunc := func() ([]net.Interface, error) {
		return []net.Interface{
			{Index: 1, Name: "eth0", Flags: net.FlagUp | net.FlagMulticast},
			{Index: 2, Name: "eth1", Flags: net.FlagMulticast},                              // Down
			{Index: 3, Name: "tun0", Flags: net.FlagUp},                                     // No multicast
			{Index: 4, Name: "lo", Flags: net.FlagUp | net.FlagLoopback | net.FlagMulticast}, // Loopback
			{Index: 5, Name: "wlan0", Flags: net.FlagUp | net.FlagMulticast},
		}, nil
	}

	b := NewWithRegister("filterbeam", 8080, mockRegisterFunc)
	b.SetInterfacesFunc(mockInterfacesFunc)
	b.addrsFunc = func(iface net.Interface) ([]net.Addr, error) {
		return []net.Addr{
			&net.IPNet{IP: net.ParseIP("192.168.1.10"), Mask: net.CIDRMask(24, 32)},
		}, nil
	}

	err := b.Start()
	if err != nil {
		t.Fatalf("unexpected error starting broadcaster: %v", err)
	}

	if len(receivedIfaces) != 2 {
		t.Fatalf("expected 2 valid interfaces, got %d", len(receivedIfaces))
	}
	if receivedIfaces[0].Name != "eth0" {
		t.Errorf("expected first valid interface eth0, got %s", receivedIfaces[0].Name)
	}
	if receivedIfaces[1].Name != "wlan0" {
		t.Errorf("expected second valid interface wlan0, got %s", receivedIfaces[1].Name)
	}

	b.Stop()
	if !mockReg.shutdownCalled {
		t.Fatalf("expected Shutdown to be called on mock registrar")
	}
}

func TestBroadcaster_NoValidMulticastInterfaces(t *testing.T) {
	mockRegisterFunc := func(instance, service, domain string, port int, text []string, ifaces []net.Interface) (Registrar, error) {
		return &mockRegistrar{}, nil
	}

	mockInterfacesFunc := func() ([]net.Interface, error) {
		return []net.Interface{
			{Index: 1, Name: "eth1", Flags: net.FlagMulticast}, // Down
			{Index: 2, Name: "tun0", Flags: net.FlagUp},        // No multicast
			{Index: 3, Name: "lo", Flags: net.FlagUp | net.FlagLoopback | net.FlagMulticast},
		}, nil
	}

	b := NewWithRegister("nomanbeam", 8080, mockRegisterFunc)
	b.SetInterfacesFunc(mockInterfacesFunc)

	err := b.Start()
	if err == nil {
		t.Fatalf("expected error when no valid multicast interface exists, got nil")
	}
}

func TestBroadcaster_InterfacesFuncError(t *testing.T) {
	mockInterfacesFunc := func() ([]net.Interface, error) {
		return nil, errors.New("network interface list failed")
	}

	b := NewWithRegister("errbeam", 8080, nil)
	b.SetInterfacesFunc(mockInterfacesFunc)

	err := b.Start()
	if err == nil {
		t.Fatalf("expected error when interfaces function fails, got nil")
	}
}

func TestBroadcaster_FilterInterfaces(t *testing.T) {
	mockReg := &mockRegistrar{}
	var passedIfaces []net.Interface

	mockRegisterFunc := func(instance, service, domain string, port int, text []string, ifaces []net.Interface) (Registrar, error) {
		passedIfaces = ifaces
		return mockReg, nil
	}

	mockIfacesProvider := func() ([]net.Interface, error) {
		return []net.Interface{
			{Name: "eth0", Flags: net.FlagUp | net.FlagMulticast},                              // Valid -> include
			{Name: "eth1", Flags: net.FlagMulticast},                                          // Down -> skip
			{Name: "eth2", Flags: net.FlagUp},                                                 // No Multicast -> skip
			{Name: "lo", Flags: net.FlagUp | net.FlagMulticast | net.FlagLoopback},              // Loopback -> skip
			{Name: "wlan0", Flags: net.FlagUp | net.FlagMulticast | net.FlagBroadcast | net.FlagPointToPoint}, // Valid -> include
		}, nil
	}

	b := NewWithInterfaces("filtertest", 8080, mockIfacesProvider, mockRegisterFunc)
	b.addrsProvider = func(iface *net.Interface) ([]net.Addr, error) {
		return []net.Addr{&net.IPNet{IP: net.ParseIP("192.168.1.50")}}, nil
	}
	err := b.Start()
	if err != nil {
		t.Fatalf("unexpected error on start: %v", err)
	}

	if len(passedIfaces) != 2 {
		t.Fatalf("expected 2 active interfaces, got %d", len(passedIfaces))
	}
	if passedIfaces[0].Name != "eth0" || passedIfaces[1].Name != "wlan0" {
		t.Fatalf("expected interfaces ['eth0', 'wlan0'], got ['%s', '%s']", passedIfaces[0].Name, passedIfaces[1].Name)
	}
}

func TestBroadcaster_NoActiveMulticastInterfaces(t *testing.T) {
	registerCalled := false
	mockRegisterFunc := func(instance, service, domain string, port int, text []string, ifaces []net.Interface) (Registrar, error) {
		registerCalled = true
		return &mockRegistrar{}, nil
	}

	mockIfacesProvider := func() ([]net.Interface, error) {
		return []net.Interface{
			{Name: "eth0", Flags: net.FlagUp},                                    // Missing FlagMulticast
			{Name: "eth1", Flags: net.FlagMulticast},                             // Missing FlagUp
			{Name: "lo", Flags: net.FlagUp | net.FlagMulticast | net.FlagLoopback}, // Loopback
		}, nil
	}

	b := NewWithInterfaces("nomanifest", 8080, mockIfacesProvider, mockRegisterFunc)
	err := b.Start()
	if err == nil {
		t.Fatalf("expected error when no active multicast interfaces found, got nil")
	}
	if registerCalled {
		t.Fatalf("registerFunc should not be called when no active multicast interfaces are found")
	}
	if !strings.Contains(err.Error(), "no active multicast network interfaces found") {
		t.Fatalf("expected 'no active multicast network interfaces found' in error, got: %v", err)
	}
}

func TestBroadcaster_GetInterfacesError(t *testing.T) {
	mockIfacesProvider := func() ([]net.Interface, error) {
		return nil, errors.New("network uninitialized")
	}

	b := NewWithInterfaces("errbeam", 8080, mockIfacesProvider, nil)
	err := b.Start()
	if err == nil {
		t.Fatalf("expected error on interface enumeration failure, got nil")
	}
	if !strings.Contains(err.Error(), "failed to get network interfaces") {
		t.Fatalf("expected 'failed to get network interfaces' in error, got: %v", err)
	}
}

func TestBroadcaster_FilterActiveInterfaces(t *testing.T) {
	ifaces := []net.Interface{
		{Index: 1, Name: "down0", Flags: net.FlagMulticast},
		{Index: 2, Name: "lo0", Flags: net.FlagUp | net.FlagLoopback | net.FlagMulticast},
		{Index: 3, Name: "nomulti0", Flags: net.FlagUp},
		{Index: 4, Name: "unaddressed0", Flags: net.FlagUp | net.FlagMulticast},
		{Index: 5, Name: "unspecified0", Flags: net.FlagUp | net.FlagMulticast},
		{Index: 6, Name: "eth0", Flags: net.FlagUp | net.FlagMulticast},
		{Index: 7, Name: "wlan0", Flags: net.FlagUp | net.FlagMulticast},
	}

	addrsMap := map[string][]net.Addr{
		"down0": {
			&net.IPNet{IP: net.ParseIP("192.168.1.10"), Mask: net.CIDRMask(24, 32)},
		},
		"lo0": {
			&net.IPNet{IP: net.ParseIP("127.0.0.1"), Mask: net.CIDRMask(8, 32)},
		},
		"nomulti0": {
			&net.IPNet{IP: net.ParseIP("10.0.0.1"), Mask: net.CIDRMask(24, 32)},
		},
		"unaddressed0": {},
		"unspecified0": {
			&net.IPNet{IP: net.ParseIP("0.0.0.0"), Mask: net.CIDRMask(0, 32)},
		},
		"eth0": {
			&net.IPNet{IP: net.ParseIP("192.168.1.20"), Mask: net.CIDRMask(24, 32)},
		},
		"wlan0": {
			&net.IPAddr{IP: net.ParseIP("fe80::1")},
		},
	}

	mockAddrsFn := func(iface net.Interface) ([]net.Addr, error) {
		return addrsMap[iface.Name], nil
	}

	active := FilterActiveInterfaces(ifaces, mockAddrsFn)
	if len(active) != 2 {
		t.Fatalf("expected 2 active interfaces, got %d", len(active))
	}
	if active[0].Name != "eth0" || active[1].Name != "wlan0" {
		t.Fatalf("expected eth0 and wlan0, got %s and %s", active[0].Name, active[1].Name)
	}
}

func TestBroadcaster_StartNoActiveInterfaces(t *testing.T) {
	mockRegCalled := false
	mockRegisterFunc := func(instance, service, domain string, port int, text []string, ifaces []net.Interface) (Registrar, error) {
		mockRegCalled = true
		return &mockRegistrar{}, nil
	}

	b := NewWithRegister("testbeam", 8080, mockRegisterFunc)
	b.ifacesFunc = func() ([]net.Interface, error) {
		return []net.Interface{
			{Index: 1, Name: "down0", Flags: net.FlagMulticast},
			{Index: 2, Name: "lo0", Flags: net.FlagUp | net.FlagLoopback | net.FlagMulticast},
		}, nil
	}
	b.addrsFunc = func(iface net.Interface) ([]net.Addr, error) {
		return []net.Addr{
			&net.IPNet{IP: net.ParseIP("127.0.0.1"), Mask: net.CIDRMask(8, 32)},
		}, nil
	}

	err := b.Start()
	if err == nil {
		t.Fatalf("expected error when no active multicast interfaces are present, got nil")
	}
	if mockRegCalled {
		t.Fatalf("expected registerFunc to not be called when no active interfaces exist")
	}
}

func TestBroadcaster_StartIfacesError(t *testing.T) {
	mockRegCalled := false
	mockRegisterFunc := func(instance, service, domain string, port int, text []string, ifaces []net.Interface) (Registrar, error) {
		mockRegCalled = true
		return &mockRegistrar{}, nil
	}

	b := NewWithRegister("testbeam", 8080, mockRegisterFunc)
	b.ifacesFunc = func() ([]net.Interface, error) {
		return nil, errors.New("network interface enumeration failed")
	}

	err := b.Start()
	if err == nil {
		t.Fatalf("expected error on interface enumeration failure, got nil")
	}
	if mockRegCalled {
		t.Fatalf("expected registerFunc to not be called on interface error")
	}
}

func TestFilterActiveInterfacesIsQuietByDefault(t *testing.T) {
	t.Setenv("BEAM_DEBUG", "")
	var buf bytes.Buffer
	old := log.Writer()
	log.SetOutput(&buf)
	defer log.SetOutput(old)

	FilterActiveInterfaces([]net.Interface{{Name: "lo", Flags: net.FlagUp | net.FlagLoopback}, {Name: "down0"}}, nil)
	if buf.Len() != 0 {
		t.Fatalf("expected no log output without BEAM_DEBUG, got %q", buf.String())
	}

	t.Setenv("BEAM_DEBUG", "1")
	FilterActiveInterfaces([]net.Interface{{Name: "lo", Flags: net.FlagUp | net.FlagLoopback}}, nil)
	if !strings.Contains(buf.String(), "skipping interface lo") {
		t.Fatalf("expected debug output with BEAM_DEBUG=1, got %q", buf.String())
	}
}

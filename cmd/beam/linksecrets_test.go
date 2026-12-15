package main

import (
	"crypto/rand"
	"encoding/json"
	"net/url"
	"strings"
	"testing"

	"github.com/beamshare/beam/internal/relay"
	"github.com/pion/webrtc/v3"
)

var testICE = []webrtc.ICEServer{
	{URLs: []string{"stun:stun.example:3478"}},
	{URLs: []string{"turn:turn.example:3478"}, Username: "alice", Credential: "s3cret"},
}

func TestPublicICEServersDropsCredentialedServers(t *testing.T) {
	got := publicICEServers(testICE)
	raw, _ := json.Marshal(got)
	if strings.Contains(string(raw), "s3cret") || strings.Contains(string(raw), "alice") || strings.Contains(string(raw), "turn.example") {
		t.Fatalf("public ICE list leaks TURN account: %s", raw)
	}
	if len(got) != 1 {
		t.Fatalf("want 1 public server, got %d", len(got))
	}
}

func TestSealRelaySecrets(t *testing.T) {
	key := make([]byte, 32)
	rand.Read(key)
	local := "http://192.168.1.20:41234/?token=lan-token"
	meta := map[string]interface{}{"name": "f"}
	if err := sealRelaySecrets(meta, key, local, testICE); err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(meta)
	for _, secret := range []string{"192.168", "lan-token", "s3cret", "alice"} {
		if strings.Contains(string(raw), secret) {
			t.Fatalf("meta leaks %q: %s", secret, raw)
		}
	}
	if _, ok := meta["local"]; ok {
		t.Fatal("meta still has a plain local")
	}
	gotLocal, err := relay.OpenSecret(key, "local", meta["local_sealed"].(string))
	if err != nil || string(gotLocal) != local {
		t.Fatalf("local_sealed = %q, %v", gotLocal, err)
	}
	gotICE, err := relay.OpenSecret(key, "ice", meta["ice_sealed"].(string))
	if err != nil {
		t.Fatal(err)
	}
	var servers []map[string]interface{}
	if err := json.Unmarshal(gotICE, &servers); err != nil || len(servers) != 2 || servers[1]["credential"] != "s3cret" {
		t.Fatalf("ice_sealed = %s, %v", gotICE, err)
	}
}

func TestSealRelaySecretsWithoutCredentialsOrKey(t *testing.T) {
	key := make([]byte, 32)
	rand.Read(key)
	meta := map[string]interface{}{}
	if err := sealRelaySecrets(meta, key, "", testICE[:1]); err != nil {
		t.Fatal(err)
	}
	if len(meta) != 0 {
		t.Fatalf("nothing to seal, got %v", meta)
	}
	// Fast mode: no key, nothing goes into the meta at all.
	if err := sealRelaySecrets(meta, nil, "http://192.168.1.20:1/?token=x", testICE); err != nil {
		t.Fatal(err)
	}
	if len(meta) != 0 {
		t.Fatalf("fast mode meta should stay empty, got %v", meta)
	}
}

func TestCustomReceiverLinkKeepsSecretsInFragment(t *testing.T) {
	local := "http://192.168.1.20:41234/?token=lan-token"
	link := customReceiverLink("https://receiver.example/", "mode=webrtc&timeout=10000", local)
	u, err := url.Parse(link)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(u.RawQuery, "token") || strings.Contains(u.RawQuery, "192.168") {
		t.Fatalf("query leaks the LAN address: %s", link)
	}
	if got := linkValues(u).Get("backend"); got != local {
		t.Fatalf("backend from fragment = %q", got)
	}
	if u.Query().Get("mode") != "webrtc" {
		t.Fatalf("mode lost: %s", link)
	}
}

func TestLinkValuesPrefersQuery(t *testing.T) {
	u, _ := url.Parse("https://r.example/?s=abc&enc=relay#k=KEY_-x%3D&l=http%3A%2F%2F10.0.0.2%3A1%2F%3Ftoken%3Dt")
	q := linkValues(u)
	if q.Get("s") != "abc" || q.Get("k") != "KEY_-x=" || q.Get("l") != "http://10.0.0.2:1/?token=t" {
		t.Fatalf("got %v", q)
	}
}

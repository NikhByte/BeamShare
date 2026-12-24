package main

import (
	"encoding/json"
	"net/url"
	"strings"

	"github.com/beamshare/beam/internal/relay"
	"github.com/pion/webrtc/v3"
)

// iceServerMaps turns ICE servers into the JSON shape browsers expect.
func iceServerMaps(servers []webrtc.ICEServer, withCredentials bool) []map[string]interface{} {
	out := make([]map[string]interface{}, 0, len(servers))
	for _, s := range servers {
		m := map[string]interface{}{"urls": s.URLs}
		if withCredentials {
			if s.Username != "" {
				m["username"] = s.Username
			}
			if cred, ok := s.Credential.(string); ok && cred != "" {
				m["credential"] = cred
			}
		}
		out = append(out, m)
	}
	return out
}

func hasICECredentials(s webrtc.ICEServer) bool {
	if s.Username != "" {
		return true
	}
	cred, ok := s.Credential.(string)
	return ok && cred != ""
}

// publicICEServers is the list the relay may see: servers that need
// credentials (TURN accounts) are left out.
func publicICEServers(servers []webrtc.ICEServer) []map[string]interface{} {
	var public []webrtc.ICEServer
	for _, s := range servers {
		if !hasICECredentials(s) {
			public = append(public, s)
		}
	}
	return iceServerMaps(public, false)
}

// sealRelaySecrets adds the values the relay must not read to a relay
// session meta, sealed with the session key: the sender's LAN address with
// its token ("local_sealed") and, when any ICE server has credentials, the
// full ICE server list ("ice_sealed"). Without a key (Fast mode) nothing is
// added: the LAN address then travels in the link fragment, and Fast mode
// has no WebRTC, so no TURN credentials are needed.
func sealRelaySecrets(meta map[string]interface{}, key []byte, localURL string, servers []webrtc.ICEServer) error {
	if len(key) != 32 {
		return nil
	}
	if localURL != "" {
		sealed, err := relay.SealSecret(key, "local", []byte(localURL))
		if err != nil {
			return err
		}
		meta["local_sealed"] = sealed
	}
	needsICE := false
	for _, s := range servers {
		if hasICECredentials(s) {
			needsICE = true
			break
		}
	}
	if needsICE {
		raw, err := json.Marshal(iceServerMaps(servers, true))
		if err != nil {
			return err
		}
		sealed, err := relay.SealSecret(key, "ice", raw)
		if err != nil {
			return err
		}
		meta["ice_sealed"] = sealed
	}
	return nil
}

// customReceiverLink builds a --receiver-url link. The sender's LAN address
// and token go in the fragment, so the host serving the receiver page never
// sees them; query carries only non-secret options such as mode=webrtc.
func customReceiverLink(base, query, localURLWithToken string) string {
	link := strings.TrimRight(base, "/") + "/"
	if query != "" {
		link += "?" + query
	}
	return link + "#backend=" + url.QueryEscape(localURLWithToken)
}

// linkValues returns a link's query values plus those in its fragment
// (#k=...&l=... or #backend=...). Query values win when both are present.
func linkValues(u *url.URL) url.Values {
	q := u.Query()
	frag := u.Fragment
	if u.RawFragment != "" {
		frag = u.RawFragment
	}
	fq, err := url.ParseQuery(strings.TrimPrefix(frag, "#"))
	if err != nil {
		return q
	}
	for k, v := range fq {
		if _, ok := q[k]; !ok {
			q[k] = v
		}
	}
	return q
}

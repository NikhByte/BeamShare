package server

import "testing"

func TestGetLocalIPHonorsBeamHost(t *testing.T) {
	t.Setenv("BEAM_HOST", "192.0.2.44")

	if got := GetLocalIP(); got != "192.0.2.44" {
		t.Fatalf("GetLocalIP() = %q, want configured BEAM_HOST", got)
	}
}

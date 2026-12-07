package control

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"testing"
)

func TestAgentDownloadBuildBinding(t *testing.T) {
	f := setup(t)
	directory := t.TempDir()
	f.s.cfg.AgentDownloadDir = directory
	f.s.cfg.RuntimeVersion = "test-build"
	type catalogue struct {
		agentArtifact
		Artifacts []agentArtifact `json:"artifacts"`
	}
	res, body := f.request(t, "GET", "/api/agent-download", nil, f.cookie, "")
	if res.StatusCode != 200 {
		t.Fatal(res.StatusCode)
	}
	native := mustJSON[catalogue](t, body)
	if len(native.Artifacts) != 1 {
		t.Fatal("bare executable must keep native download")
	}
	res, _ = f.request(t, "GET", "/api/agent-download", nil, nil, "")
	if res.StatusCode != 401 {
		t.Fatal("unauthenticated catalogue")
	}
	for _, query := range []string{"../tunnel", "linux_386", "windows_amd64.exe"} {
		res, _ = f.request(t, "GET", "/api/agent-download?platform="+query, nil, f.cookie, "")
		if res.StatusCode != 400 {
			t.Fatalf("invalid platform accepted: %s", query)
		}
	}
	res, _ = f.request(t, "POST", "/api/users", map[string]any{"username": "download-viewer", "password": testPassword, "siteIDs": []string{}}, f.cookie, "")
	if res.StatusCode != 201 {
		t.Fatal("create download viewer", res.StatusCode)
	}
	res, _ = f.request(t, "POST", "/api/login", map[string]string{"username": "download-viewer", "password": testPassword}, nil, "")
	if res.StatusCode != 200 {
		t.Fatal("login viewer")
	}
	viewer := res.Cookies()[0]
	for _, path := range []string{"/api/agent-download", "/api/agent-download?download=1"} {
		response, _ := f.request(t, "GET", path, nil, viewer, "")
		if response.StatusCode != 403 {
			t.Fatal("viewer can download Agent")
		}
	}

	foreign := "darwin_arm64"
	if runtime.GOOS == "darwin" {
		foreign = "windows_arm64"
	}
	system, arch := "darwin", "arm64"
	if runtime.GOOS == "darwin" {
		system = "windows"
	}
	source := filepath.Join(t.TempDir(), "agent.go")
	if err := os.WriteFile(source, []byte("package main\nfunc main() {}\n"), 0600); err != nil {
		t.Fatal(err)
	}
	binary := filepath.Join(directory, "tunnel_"+foreign)
	if system == "windows" {
		binary += ".exe"
	}
	command := exec.Command("go", "build", "-o", binary, source)
	command.Env = append(os.Environ(), "CGO_ENABLED=0", "GOOS="+system, "GOARCH="+arch)
	if out, err := command.CombinedOutput(); err != nil {
		t.Fatalf("cross compile fixture: %v %s", err, out)
	}
	file, err := os.Open(binary)
	if err != nil {
		t.Fatal(err)
	}
	artifact, err := executableArtifact(file, system, arch, "test-build")
	file.Close()
	if err != nil {
		t.Fatal(err)
	}
	native.agentArtifact.BuildID = "this-batch"
	artifact.BuildID = "this-batch"
	write := func(platform string, a agentArtifact) {
		t.Helper()
		data, _ := json.Marshal(a)
		if err := os.WriteFile(filepath.Join(directory, platform+".json"), data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	write(native.OS+"_"+native.Arch, native.agentArtifact)
	write(foreign, artifact)
	res, body = f.request(t, "GET", "/api/agent-download", nil, f.cookie, "")
	if res.StatusCode != 200 || len(mustJSON[catalogue](t, body).Artifacts) != 2 {
		t.Fatal("same build artifact not offered")
	}
	res, body = f.request(t, "GET", artifact.URL, nil, f.cookie, "")
	sum := sha256.Sum256(body)
	if res.StatusCode != 200 || hex.EncodeToString(sum[:]) != artifact.SHA256 || res.Header.Get("X-Content-SHA256") != artifact.SHA256 {
		t.Fatal("download bytes/checksum mismatch")
	}
	if res.Header.Get("Content-Disposition") != `attachment; filename="`+artifact.Filename+`"` {
		t.Fatal("download filename")
	}
	for _, mode := range []string{"other-batch", "other-version", "native-mismatch", "corrupt", "wrong-platform", "escape", "missing"} {
		t.Run(mode, func(t *testing.T) {
			changed := artifact
			switch mode {
			case "other-batch":
				changed.BuildID = "old-batch"
			case "other-version":
				changed.Version = "old-version"
			case "native-mismatch":
				changedNative := native.agentArtifact
				changedNative.SHA256 = "old-executable"
				write(native.OS+"_"+native.Arch, changedNative)
				defer write(native.OS+"_"+native.Arch, native.agentArtifact)
			case "corrupt":
				changed.SHA256 = "invalid"
			case "wrong-platform":
				changed.Arch = "amd64"
			case "escape":
				outside := filepath.Join(t.TempDir(), "outside")
				if err := os.Rename(binary, outside); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink(outside, binary); err != nil {
					t.Fatal(err)
				}
				defer func() { os.Remove(binary); os.Rename(outside, binary) }()
			case "missing":
				if err := os.Rename(binary, binary+".away"); err != nil {
					t.Fatal(err)
				}
				defer os.Rename(binary+".away", binary)
			}
			write(foreign, changed)
			defer write(foreign, artifact)
			response, _ := f.request(t, "GET", "/api/agent-download?platform="+foreign+"&download=1", nil, f.cookie, "")
			if response.StatusCode != http.StatusNotFound {
				t.Fatalf("unverified artifact served: %d", response.StatusCode)
			}
			response, data := f.request(t, "GET", "/api/agent-download", nil, f.cookie, "")
			if response.StatusCode != 200 || len(mustJSON[catalogue](t, data).Artifacts) != 1 {
				t.Fatal("invalid artifact offered")
			}
		})
	}
}

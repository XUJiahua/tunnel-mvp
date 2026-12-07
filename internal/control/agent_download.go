package control

import (
	"crypto/sha256"
	"debug/buildinfo"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"strconv"
)

var agentPlatforms = []string{"linux_amd64", "linux_arm64", "darwin_arm64", "darwin_amd64", "windows_amd64", "windows_arm64"}

type agentArtifact struct {
	OS       string `json:"os"`
	Arch     string `json:"arch"`
	Version  string `json:"version"`
	SHA256   string `json:"sha256"`
	Filename string `json:"filename"`
	URL      string `json:"url"`
	BuildID  string `json:"buildID,omitempty"`
}

func supportedAgentPlatform(platform string) bool {
	for _, p := range agentPlatforms {
		if p == platform {
			return true
		}
	}
	return false
}

func executableArtifact(f *os.File, system, arch, version string) (agentArtifact, error) {
	info, err := f.Stat()
	if err != nil {
		return agentArtifact{}, err
	}
	if !info.Mode().IsRegular() {
		return agentArtifact{}, fmt.Errorf("not a regular executable")
	}
	h := sha256.New()
	if _, err := io.Copy(h, io.NewSectionReader(f, 0, info.Size())); err != nil {
		return agentArtifact{}, err
	}
	name := "tunnel"
	if system == "windows" {
		name += ".exe"
	}
	return agentArtifact{OS: system, Arch: arch, Version: version, SHA256: hex.EncodeToString(h.Sum(nil)), Filename: name, URL: "/api/agent-download?platform=" + system + "_" + arch + "&download=1"}, nil
}

func artifactRecord(root *os.Root, platform string) (agentArtifact, error) {
	f, err := root.Open(platform + ".json")
	if err != nil {
		return agentArtifact{}, err
	}
	defer f.Close()
	var artifact agentArtifact
	err = json.NewDecoder(io.LimitReader(f, 4096)).Decode(&artifact)
	return artifact, err
}

// openBundledArtifact only accepts fixed platform names. OpenRoot confines all
// file access to the administrator-owned bundle, including symlink resolution.
// Hashing and streaming use the same open file, so replacing a bundle cannot
// substitute unverified bytes between the integrity check and the response.
func openBundledArtifact(root *os.Root, platform string, native agentArtifact) (*os.File, agentArtifact, error) {
	record, err := artifactRecord(root, platform)
	if err != nil {
		return nil, agentArtifact{}, err
	}
	if record.OS+"_"+record.Arch != platform || record.BuildID != native.BuildID || record.Version != native.Version {
		return nil, agentArtifact{}, fmt.Errorf("Agent build mismatch")
	}
	name := "tunnel_" + platform
	if record.OS == "windows" {
		name += ".exe"
	}
	f, err := root.Open(name)
	if err != nil {
		return nil, agentArtifact{}, err
	}
	actual, err := executableArtifact(f, record.OS, record.Arch, record.Version)
	if err == nil && actual.SHA256 != record.SHA256 {
		err = fmt.Errorf("Agent checksum mismatch")
	}
	if err == nil {
		var info *debug.BuildInfo
		info, err = buildinfo.Read(f)
		if err == nil {
			settings := map[string]string{}
			for _, setting := range info.Settings {
				settings[setting.Key] = setting.Value
			}
			if settings["GOOS"] != record.OS || settings["GOARCH"] != record.Arch {
				err = fmt.Errorf("Agent executable platform mismatch")
			}
		}
	}
	if err != nil {
		f.Close()
		return nil, agentArtifact{}, err
	}
	return f, actual, nil
}

func (s *Server) agentDownload(w http.ResponseWriter, r *http.Request) {
	u, _, ok := s.currentUser(r)
	if !ok {
		fail(w, 401, "sign in required")
		return
	}
	if !hasPermission(u, "sites:manage") {
		fail(w, 403, "site management permission required")
		return
	}
	platform := r.URL.Query().Get("platform")
	if platform != "" && !supportedAgentPlatform(platform) {
		fail(w, 400, "unsupported Agent platform")
		return
	}
	path, err := os.Executable()
	if err != nil {
		fail(w, 503, "Agent binary unavailable")
		return
	}
	directory := s.cfg.AgentDownloadDir
	if directory == "" {
		directory = filepath.Join(filepath.Dir(path), "agent-downloads")
	}
	if runtime.GOOS == "linux" {
		path = "/proc/self/exe"
	}
	f, err := os.Open(path)
	if err != nil {
		fail(w, 503, "Agent binary unavailable")
		return
	}
	defer f.Close()
	native, err := executableArtifact(f, runtime.GOOS, runtime.GOARCH, s.cfg.RuntimeVersion)
	if err != nil {
		fail(w, 503, "Agent checksum unavailable")
		return
	}
	selected := native
	artifacts := []agentArtifact{native}
	// A shared version string alone cannot identify a development build. The
	// native checksum binds the whole batch to this exact running Server.
	root, rootErr := os.OpenRoot(directory)
	if rootErr == nil {
		defer root.Close()
		record, recordErr := artifactRecord(root, runtime.GOOS+"_"+runtime.GOARCH)
		if recordErr == nil && record.OS == native.OS && record.Arch == native.Arch && record.SHA256 == native.SHA256 && record.Version == native.Version && record.BuildID != "" {
			bound := native
			bound.BuildID = record.BuildID
			for _, p := range agentPlatforms {
				if p == native.OS+"_"+native.Arch {
					continue
				}
				// Downloads verify only their requested artifact; catalogue requests verify all.
				if r.URL.Query().Get("download") == "1" && p != platform {
					continue
				}
				other, artifact, openErr := openBundledArtifact(root, p, bound)
				if openErr != nil {
					continue
				}
				artifacts = append(artifacts, artifact)
				if platform == p {
					selected = artifact
					if r.URL.Query().Get("download") == "1" {
						f = other
						defer other.Close()
						break
					}
				}
				other.Close()
			}
		}
	}
	if platform != "" && platform != selected.OS+"_"+selected.Arch {
		fail(w, 404, "Agent platform unavailable for this build")
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	if r.URL.Query().Get("download") != "1" {
		jsonOut(w, 200, struct {
			agentArtifact
			Artifacts []agentArtifact `json:"artifacts"`
		}{selected, artifacts})
		return
	}
	info, err := f.Stat()
	if err != nil {
		fail(w, 503, "Agent binary unavailable")
		return
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Disposition", `attachment; filename="`+selected.Filename+`"`)
	w.Header().Set("Content-Length", strconv.FormatInt(info.Size(), 10))
	w.Header().Set("X-Content-SHA256", selected.SHA256)
	_, _ = io.Copy(w, io.NewSectionReader(f, 0, info.Size()))
}

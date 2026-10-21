package state

import (
	"context"
	"database/sql"
	"errors"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/XUJiahua/tunnel-mvp/internal/testpostgres"
)

func enrollmentSample(t *testing.T) State {
	s := agentSample(t)
	s.Agents[0].Hostname = "edge-01"
	s.Agents[0].AutomaticName = true
	s.Agents[0].Enrollment = &AgentEnrollment{RequestID: "request-one", ServiceID: s.Services[0].ID, URL: s.Services[0].URL, Allow: []NetworkRule{{CIDR: "127.0.0.1/32", Ports: []int{3000}}}}
	return s
}
func TestEnrollmentPersistenceBackupAndV10Upgrade(t *testing.T) {
	for _, kind := range []string{JSON, SQLite} {
		t.Run(kind, func(t *testing.T) {
			s := enrollmentSample(t)
			dir := t.TempDir()
			r := mustOpen(t, dir, kind, s)
			if kind == SQLite {
				if _, err := r.disk.(*sqliteBackend).db.Exec("PRAGMA user_version=10"); err != nil {
					t.Fatal(err)
				}
			}
			r.Close()
			r = mustOpen(t, dir, kind, State{})
			if !reflect.DeepEqual(s, r.Snapshot()) {
				t.Fatal("enrollment lost on reopen/upgrade")
			}
			r.Close()
			backup := filepath.Join(t.TempDir(), "state.json")
			if _, err := Export(dir, kind, backup); err != nil {
				t.Fatal(err)
			}
			for _, target := range []string{JSON, SQLite} {
				dest := t.TempDir()
				if _, err := Restore(dest, target, backup); err != nil {
					t.Fatal(err)
				}
				if !reflect.DeepEqual(s, mustOpen(t, dest, target, State{}).Snapshot()) {
					t.Fatal("enrollment lost on restore")
				}
			}
		})
	}
}
func TestEnrollmentValidation(t *testing.T) {
	for _, mode := range []string{"hostname", "request", "duplicate", "scope", "service", "url"} {
		t.Run(mode, func(t *testing.T) {
			s := enrollmentSample(t)
			switch mode {
			case "hostname":
				s.Agents[0].Hostname = "host\nforged"
			case "request":
				s.Agents[0].Enrollment.RequestID = ""
			case "duplicate":
				a := s.Agents[0]
				a.ID = "another"
				a.TokenHash = s.Sites[0].TokenHash[:63] + "f"
				s.Agents = append(s.Agents, a)
			case "scope":
				s.Agents[0].Enrollment.Allow = nil
			case "service":
				s.Agents[0].Enrollment.ServiceID = "unknown"
			case "url":
				s.Agents[0].Enrollment.URL = "file:///etc/passwd"
			}
			if Validate(&s) == nil {
				t.Fatal("invalid enrollment accepted")
			}
		})
	}
}
func TestPostgresEnrollmentModelUpgradeRequiresStoppedRepositories(t *testing.T) {
	dsn := testpostgres.Database(t)
	s := enrollmentSample(t)
	p := mustPostgres(t, dsn, s)
	db, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err = db.Exec(`UPDATE tunnel_state.meta SET model_version=10 WHERE singleton`); err != nil {
		t.Fatal(err)
	}
	q, err := OpenPostgres(context.Background(), dsn, nil)
	if q != nil {
		q.Close()
		t.Fatal("upgraded a live model")
	}
	if !errors.Is(err, ErrPostgresBusy) {
		t.Fatalf("expected lifecycle fence: %v", err)
	}
	p.Close()
	q, err = OpenPostgres(context.Background(), dsn, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer q.Close()
	if !reflect.DeepEqual(s, q.Snapshot()) {
		t.Fatal("model upgrade changed configuration")
	}
	var model int
	if err = db.QueryRow(`SELECT model_version FROM tunnel_state.meta WHERE singleton`).Scan(&model); err != nil || model != SchemaVersion {
		t.Fatal("model version was not upgraded")
	}
}

package state

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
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
	for _, kind := range []string{SQLite} {
		t.Run(kind, func(t *testing.T) {
			s := enrollmentSample(t)
			dir := t.TempDir()
			r := mustOpen(t, dir, kind, s)
			if kind == SQLite {
				if _, err := r.disk.db.Exec("PRAGMA user_version=10"); err != nil {
					t.Fatal(err)
				}
			}
			r.Close()
			r = mustOpen(t, dir, kind, State{})
			if !reflect.DeepEqual(s, r.Snapshot()) {
				t.Fatal("enrollment lost on reopen/upgrade")
			}
			r.Close()
			backup := filepath.Join(t.TempDir(), "backup.json")
			if _, err := Export(dir, kind, backup); err != nil {
				t.Fatal(err)
			}
			for _, target := range []string{SQLite} {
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
	for _, previous := range []int{10, 11} {
		t.Run(fmt.Sprint(previous), func(t *testing.T) {
			dsn := testpostgres.Database(t)
			s := enrollmentSample(t)
			p := mustPostgres(t, dsn, s)
			db, err := sql.Open("postgres", dsn)
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			if _, err = db.Exec(`UPDATE tunnel_state.meta SET model_version=$1 WHERE singleton`, previous); err != nil {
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

		})
	}
}

func TestAgentAdmissionV11UpgradeAndBackup(t *testing.T) {
	legacy := enrollmentSample(t)
	dir := t.TempDir()
	r := mustOpen(t, dir, SQLite, legacy)
	if _, err := r.disk.db.Exec("PRAGMA user_version=11"); err != nil {
		t.Fatal(err)
	}
	r.Close()
	r = mustOpen(t, dir, SQLite, State{})
	if !reflect.DeepEqual(legacy, r.Snapshot()) || r.Snapshot().Agents[0].PendingVerification {
		t.Fatal("upgrade changed existing Agent admission")
	}
	if err := r.Update(func(st *State) error {
		a := &st.Agents[0]
		a.PendingVerification = true
		a.Enrollment.ExistingSite = true
		a.Enrollment.Revision = 1
		a.Enrollment.ServiceID = ""
		a.Enrollment.URL = ""
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	pending := r.Snapshot()
	r.Close()
	backup := filepath.Join(t.TempDir(), "pending.json")
	if _, err := Export(dir, SQLite, backup); err != nil {
		t.Fatal(err)
	}
	target := t.TempDir()
	if _, err := Restore(target, SQLite, backup); err != nil {
		t.Fatal(err)
	}
	restored := mustOpen(t, target, SQLite, State{})
	defer restored.Close()
	if !reflect.DeepEqual(pending, restored.Snapshot()) {
		t.Fatal("backup lost pending admission")
	}
	for _, mode := range []string{"no-enrollment", "completed-pending", "incomplete-active", "shared-application", "revision-overflow", "missing-revision", "legacy-revision"} {
		broken := Clone(pending)
		switch mode {
		case "no-enrollment":
			broken.Agents[0].Enrollment = nil
		case "completed-pending":
			broken.Agents[0].Enrollment.Completed = true
		case "incomplete-active":
			broken.Agents[0].PendingVerification = false
		case "shared-application":
			broken.Agents[0].Enrollment.ServiceID = broken.Services[0].ID
		case "revision-overflow":
			broken.Agents[0].Enrollment.Revision = 1 << 63
		case "missing-revision":
			broken.Agents[0].Enrollment.Revision = 0
		case "legacy-revision":
			broken.Agents[0].PendingVerification = false
			broken.Agents[0].Enrollment.ExistingSite = false
		}
		if Validate(&broken) == nil {
			t.Fatalf("invalid admission accepted: %s", mode)
		}
	}
}

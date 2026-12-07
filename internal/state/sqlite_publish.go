package state

import (
	"os"
	"path/filepath"
)

func publishSQLite(dir string, s State) error {
	f, err := os.CreateTemp(dir, ".tunnel-sqlite-*")
	if err != nil {
		return err
	}
	temp := f.Name()
	if err = f.Close(); err != nil {
		_ = os.Remove(temp)
		return err
	}
	defer os.Remove(temp)
	db, err := createSQLite(temp, s)
	if err != nil {
		return err
	}
	if err = db.close(); err != nil {
		return err
	}
	f, err = os.OpenFile(temp, os.O_RDWR, 0600)
	if err != nil {
		return err
	}
	err = f.Sync()
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return linkNew(temp, filepath.Join(dir, "state.db"))
}

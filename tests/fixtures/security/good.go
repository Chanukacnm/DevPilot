// The safe forms of the same operations: nothing here may be reported.
package main

import (
	"crypto/rand"
	"crypto/sha256"
	"os/exec"
	"path/filepath"
)

func ok(w http.ResponseWriter, r *http.Request) {
	exec.Command("git", "log", branch).Run()
	db.Query("SELECT * FROM users WHERE id = $1", id)
	h := sha256.Sum256(body)
	cfg := &tls.Config{MinVersion: tls.VersionTLS12}
	buf := make([]byte, 32)
	rand.Read(buf)
	sessionToken := hex.EncodeToString(buf)
	data, _ := os.ReadFile(filepath.Join(root, filepath.Base(r.URL.Query().Get("name"))))
	http.SetCookie(w, &http.Cookie{Name: "session", Value: v, HttpOnly: true, Secure: true})
}

// Insecure on purpose: each line after an "expect-next" marker must be reported with that rule.
package main

import (
	"crypto/md5"
	"crypto/tls"
	"math/rand"
	"net/http"
	"os"
	"os/exec"
)

func handler(w http.ResponseWriter, r *http.Request) {
	// expect-next: command-concat
	exec.Command("sh", "-c", "ls "+r.URL.Query().Get("dir")).Run()
	// expect-next: sql-concat
	db.Query(fmt.Sprintf("SELECT * FROM users WHERE id = %s", r.FormValue("id")))
	// expect-next: weak-password-hash
	sum := md5.Sum([]byte(password))
	// expect-next: tls-verification-off
	cfg := &tls.Config{InsecureSkipVerify: true}
	// expect-next: jwt-unverified
	tok, _, _ := new(jwt.Parser).ParseUnverified(raw, claims)
	// expect-next: insecure-random-token
	sessionToken := rand.Int63()
	// expect-next: path-from-request
	data, _ := os.ReadFile("/srv/files/" + r.URL.Query().Get("name"))
	// expect-next: cookie-flags-off
	http.SetCookie(w, &http.Cookie{Name: "session", Value: v, HttpOnly: false})
}

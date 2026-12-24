// Insecure on purpose: each line after an "expect-next" marker must be reported with that rule.
class Bad {
    void run() throws Exception {
        // expect-next: command-concat
        Runtime.getRuntime().exec("ping " + request.getParameter("host"));
        // expect-next: sql-concat
        stmt.executeQuery("SELECT * FROM users WHERE name = '" + name + "'");
        // expect-next: weak-password-hash
        byte[] h = MessageDigest.getInstance("MD5").digest(password.getBytes());
        // expect-next: tls-verification-off
        HttpClients.custom().setSSLHostnameVerifier(NoopHostnameVerifier.INSTANCE).build();
        // expect-next: jwt-unverified
        Jwts.parser().parseClaimsJwt(token);
        // expect-next: insecure-random-token
        String resetToken = Long.toString(new Random().nextLong());
        // expect-next: path-from-request
        File f = new File("/srv/files/" + request.getParameter("name"));
        // expect-next: cors-any-origin-credentials
        registry.addMapping("/**").allowedOrigins("*").allowCredentials(true);
        // expect-next: cookie-flags-off
        Cookie cookie = new Cookie("session", id); cookie.setHttpOnly(false);
    }
}

// Insecure on purpose: each line after an "expect-next" marker must be reported with that rule.
public class Bad {
    public void Run() {
        // expect-next: command-concat
        Process.Start("cmd.exe", "/c dir " + Request.Query["path"]);
        // expect-next: sql-concat
        var cmd = new SqlCommand($"SELECT * FROM Users WHERE Name = '{name}'", conn);
        // expect-next: weak-password-hash
        var hash = MD5.Create().ComputeHash(Encoding.UTF8.GetBytes(password));
        // expect-next: tls-verification-off
        handler.ServerCertificateCustomValidationCallback = (m, c, ch, e) => true;
        // expect-next: jwt-unverified
        var p = new TokenValidationParameters { RequireSignedTokens = false };
        // expect-next: insecure-random-token
        var resetToken = new Random().Next().ToString();
        // expect-next: path-from-request
        var text = File.ReadAllText(Path.Combine(root, Request.Query["file"]));
        // expect-next: cors-any-origin-credentials
        policy.AllowAnyOrigin().AllowCredentials();
        // expect-next: cookie-flags-off
        Response.Cookies.Append("session", id, new CookieOptions { HttpOnly = false });
    }
}

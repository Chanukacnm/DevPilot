# Insecure on purpose: each line after an "expect-next" marker must be reported with that rule.
# expect-next: debug-in-production
DEBUG = True
# expect-next: cookie-flags-off
CSRF_COOKIE_SECURE = False

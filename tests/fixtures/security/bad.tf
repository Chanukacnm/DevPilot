# Insecure on purpose: each line after an "expect-next" marker must be reported with that rule.
resource "aws_s3_bucket_acl" "site" {
  bucket = aws_s3_bucket.site.id
  # expect-next: public-storage
  acl    = "public-read"
}

resource "aws_security_group" "admin" {
  name = "admin"
  # expect-next: open-admin-port
  ingress {
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

# expect-next: open-admin-port
resource "aws_security_group_rule" "db" {
  type        = "ingress"
  from_port   = 3000
  to_port     = 6000
  protocol    = "tcp"
  cidr_blocks = ["0.0.0.0/0"]
}

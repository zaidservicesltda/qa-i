# Q-AI — QA Inteligente Autônomo

## Security Architecture

Every file in this project follows the security controls documented in
`qai-security-architecture.pdf`. Each commit represents a specific
security layer with inline comments explaining the WHY behind each decision.

### Commit Convention
- `sec:` — Security implementation
- `feat:` — Feature implementation  
- `fix:` — Bug fix
- `chore:` — Maintenance

### Quick Security Checklist
- [ ] Never commit .env files
- [ ] All credentials via vault/env vars
- [ ] CSP headers configured
- [ ] Rate limiting enabled
- [ ] Input validation on all routes
- [ ] HMAC validation on webhooks
- [ ] PII redaction in all loggers

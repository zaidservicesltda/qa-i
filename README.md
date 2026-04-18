# Q-AI — QA Inteligente Autônomo

> Plataforma de QA com IA que analisa PRs, executa testes autônomos e conversa com 6 modelos de IA.

## Deploy

| Serviço | Plataforma | Comando |
|---------|-----------|---------|
| Frontend | **Vercel** | Conecte este repo, root directory = `frontend` |
| Backend | **Railway** | Conecte este repo, root directory = `backend` |

## Quick Start Local

```bash
# Frontend
cd frontend
npm install
npm run dev
# → http://localhost:3000

# Backend (em outro terminal)
cd backend
cp .env.example .env   # Preencha as API keys
npm install
npm run dev
# → http://localhost:3001
```

## Estrutura

```
├── frontend/               ← Vite + React (deploy Vercel)
│   ├── index.html
│   ├── package.json
│   ├── vite.config.js
│   ├── vercel.json
│   └── src/
│       ├── main.jsx        ← Entry point
│       └── App.jsx         ← Q-AI component (WCAG 2.2 AA)
│
├── backend/                ← Fastify + Playwright (deploy Railway)
│   ├── package.json
│   ├── Dockerfile
│   ├── .env.example
│   └── src/
│       ├── index.js
│       ├── server.js
│       ├── lib/            ← Security modules
│       │   ├── crypto.js   ← AES-256-GCM
│       │   ├── webhook.js  ← HMAC-SHA256
│       │   ├── logger.js   ← PII redaction
│       │   ├── sanitize.js ← XSS/SSRF guard
│       │   ├── csrf.js     ← CSRF protection
│       │   ├── sandbox.js  ← Playwright isolation
│       │   └── providers/  ← 6 LLM providers
│       └── routes/         ← 11 API endpoints
│
├── docs/
│   └── qai-security-architecture.pdf
│
├── vercel.json             ← Root Vercel config
└── qai.code-workspace      ← VSCode workspace
```

## Features

- 🔍 **PR Analysis** — Gera e executa testes a partir de diffs do GitHub
- 🤖 **Autonomous Agent** — Lê documentação, detecta login, executa fluxos E2E
- 💬 **Multi-LLM Chat** — Claude, GPT, Gemini, Grok, DeepSeek, Llama
- ⚔️ **Arena Mode** — Mesma pergunta para múltiplas IAs lado a lado
- 🤝 **Consensus Mode** — Síntese da melhor resposta de todas as IAs
- 📄 **PDF Reports** — Gerados localmente, nunca enviados ao servidor
- ♿ **WCAG 2.2 AA** — Acessibilidade completa
- 🔒 **OWASP 2025** — 10/10 categorias cobertas

## Licença

Proprietário — ZaidServices LTDA

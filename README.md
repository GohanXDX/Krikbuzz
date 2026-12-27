# Krikbuzz Live (MERN + FastAPI AI service)

    frontend/  React, Tailwind
    server/    Express, WebSocket, simulator, MongoDB
    ai/        FastAPI, LangChain, Groq

## Run (3 terminals, MongoDB running)
    cd ai && pip install -r requirements.txt && uvicorn app:app --port 8001 --env-file .env
    cd server && npm install && npm start
    cd frontend && npm install && npm run dev

Copy each `.env.example` to `.env` and fill it in (needs Node 22+). Variables:
- ai: GROQ_API_KEY, GROQ_MODEL, AI_KEY
- server: MONGO_URL, JWT_SECRET, AI_URL, AI_KEY, ADMIN_EMAIL, ADMIN_PASSWORD, REDIS_URL, VAPID_PUBLIC, VAPID_PRIVATE
- frontend: VITE_API

Second instance: `PORT=8002 SIMULATOR=0 npm start` with the same REDIS_URL, MONGO_URL and JWT_SECRET.

Tests: `npm test` in server (server running). Load test: `python ai/loadtest.py ws://localhost:8000`.

## Design
- Reconnect: live messages are held while balls after `since` are replayed; duplicates are skipped by seq.
- No invented stats: the LLM picks a question type; code computes the numbers.
- At 100k fans: per-instance fan-out breaks first; add instances behind a load balancer.

Built with AI assistance.

import os, re
from fastapi import Depends, FastAPI, Header, HTTPException
from pydantic import BaseModel
import ai

def guard(x_ai_key: str = Header("")):
    if x_ai_key != os.getenv("AI_KEY", ""):
        raise HTTPException(401)

app = FastAPI(dependencies=[Depends(guard)])

class In(BaseModel):
    text: str

async def rewrite(system, facts):
    out = await ai.run(system + " Use only these facts. Add no numbers or names.", facts)
    ok = out and set(re.findall(r"\d+", out)) <= set(re.findall(r"\d+", facts))
    return {"out": out if ok else facts}

@app.post("/commentary")
async def commentary(i: In):
    return await rewrite("Write one short cricket commentary line.", i.text)

@app.post("/summary")
async def summary(i: In):
    return await rewrite("Write a short innings summary covering the 3 highlights.", i.text)

@app.post("/moderate")
async def moderate(i: In):
    return {"out": await ai.is_abusive(i.text)}

@app.post("/intent")
async def intent(i: In):
    return {"out": await ai.intent(i.text)}

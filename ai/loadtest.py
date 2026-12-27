import asyncio, json, sys, time
import urllib.request
import websockets

async def main(base):
    seen = {}
    last = json.load(urllib.request.urlopen(base.replace("ws", "http", 1) + "/api/matches"))[0]["last_seq"]
    async def fan():
        async with websockets.connect(base + f"/ws?matchId=demo&since={last}") as ws:
            end = time.time() + 20
            while time.time() < end:
                m = json.loads(await ws.recv())
                if m["type"] == "ball":
                    seen.setdefault(m["seq"], []).append(time.time())
    await asyncio.gather(*(fan() for _ in range(50)))
    full = [t for t in seen.values() if len(t) == 50]
    print(f"balls: {len(seen)}, reached all 50: {len(full)}, worst spread: {max((max(t) - min(t) for t in full), default=0):.3f}s")

asyncio.run(main(sys.argv[1]))

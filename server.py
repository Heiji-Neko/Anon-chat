# server.py
import os, json, asyncio
from datetime import datetime
from typing import Optional, Dict, Any, List

from fastapi import FastAPI, Request, WebSocket, WebSocketDisconnect, HTTPException
from fastapi.responses import HTMLResponse
from fastapi.staticfiles import StaticFiles
from fastapi.middleware.cors import CORSMiddleware
from starlette.concurrency import run_in_threadpool

from sqlalchemy import create_engine, Column, Integer, String, Text, DateTime, Boolean
from sqlalchemy.orm import sessionmaker, declarative_base

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DATABASE_URL = os.environ.get("DATABASE_URL", "sqlite:///" + os.path.join(BASE_DIR, "chat.db"))

engine = create_engine(
    DATABASE_URL,
    connect_args={"check_same_thread": False} if DATABASE_URL.startswith("sqlite") else {}
)
SessionLocal = sessionmaker(bind=engine)
Base = declarative_base()

class User(Base):
    __tablename__ = "users"
    id = Column(Integer, primary_key=True)
    username = Column(String, unique=True, index=True, nullable=False)
    pub_enc_pem = Column(Text, nullable=False)
    pub_sign_pem = Column(Text, nullable=False)
    created_at = Column(DateTime, default=datetime.utcnow)

class Message(Base):
    __tablename__ = "messages"
    id = Column(Integer, primary_key=True)
    to_user = Column(String, index=True, nullable=False)
    from_user = Column(String, index=True, nullable=False)
    algo = Column(String, nullable=True)
    payload = Column(Text, nullable=False)
    created_at = Column(DateTime, default=datetime.utcnow)
    delivered = Column(Boolean, default=False)
    delivered_at = Column(DateTime, nullable=True)

Base.metadata.create_all(engine)

app = FastAPI(title="Anon Chat — E2E")
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_credentials=True,
                   allow_methods=["*"], allow_headers=["*"])

# static & templates (facultatif si tu sers via Nginx directement)
if os.path.isdir(os.path.join(BASE_DIR, "static")):
    app.mount("/static", StaticFiles(directory=os.path.join(BASE_DIR, "static")), name="static")

connected_ws: Dict[str, WebSocket] = {}
_ws_lock = asyncio.Lock()

# --------- DB helpers ----------
def db_register_user(username: str, pub_enc_pem: str, pub_sign_pem: str):
    db = SessionLocal()
    try:
        if db.query(User).filter(User.username == username).first():
            raise ValueError("username already exists")
        u = User(username=username, pub_enc_pem=pub_enc_pem, pub_sign_pem=pub_sign_pem)
        db.add(u); db.commit()
        return {"ok": True}
    finally:
        db.close()

def db_users_map():
    db = SessionLocal()
    try:
        out = {}
        for r in db.query(User).order_by(User.username.asc()).all():
            out[r.username] = {"pub_enc_pem": r.pub_enc_pem, "pub_sign_pem": r.pub_sign_pem}
        return out
    finally: db.close()

def db_get_user(username: str):
    db = SessionLocal()
    try:
        r = db.query(User).filter(User.username == username).first()
        return None if not r else {"username": r.username, "pub_enc_pem": r.pub_enc_pem, "pub_sign_pem": r.pub_sign_pem}
    finally: db.close()

def db_store_message(from_user: str, to_user: str, algo: str, payload: Dict[str, Any]) -> int:
    db = SessionLocal()
    try:
        m = Message(from_user=from_user, to_user=to_user, algo=algo, payload=json.dumps(payload))
        db.add(m); db.commit(); db.refresh(m)
        return m.id
    finally: db.close()

def db_get_undelivered(username: str):
    db = SessionLocal()
    try:
        rows = db.query(Message).filter(Message.to_user == username, Message.delivered == False).order_by(Message.id.asc()).all()
        return [{
            "id": r.id, "from_user": r.from_user, "to_user": r.to_user,
            "algo": r.algo, "payload": json.loads(r.payload), "created_at": r.created_at.isoformat()
        } for r in rows]
    finally: db.close()

def db_mark_delivered(msg_id: int):
    db = SessionLocal()
    try:
        r = db.query(Message).filter(Message.id == msg_id).first()
        if r:
            r.delivered = True
            r.delivered_at = datetime.utcnow()
            db.commit()
    finally: db.close()

async def try_push_ws(msg_obj: Dict[str, Any]) -> bool:
    async with _ws_lock:
        ws = connected_ws.get(msg_obj["to_user"])
    if not ws: return False
    try:
        await ws.send_json({"type": "message", "message": msg_obj})
        await run_in_threadpool(db_mark_delivered, msg_obj["id"])
        return True
    except Exception:
        return False

# --------- REST ----------
@app.post("/register")
async def register(data: Dict[str, str]):
    try:
        res = await run_in_threadpool(db_register_user, data["username"], data["pub_enc_pem"], data["pub_sign_pem"])
        return res
    except ValueError as e:
        raise HTTPException(400, str(e))

@app.get("/users")
async def users():
    return await run_in_threadpool(db_users_map)

@app.get("/users/{username}")
async def get_user(username: str):
    r = await run_in_threadpool(db_get_user, username)
    if not r: raise HTTPException(404, "user not found")
    return r

@app.post("/send")
async def send(data: Dict[str, Any]):
    try:
        from_user = data["from_user"]; to_user = data["to_user"]; payload = data["payload"]
        algo = data.get("algo", "")
    except Exception:
        raise HTTPException(400, "invalid payload")
    if not await run_in_threadpool(db_get_user, from_user):
        raise HTTPException(404, "sender not registered")
    if not await run_in_threadpool(db_get_user, to_user):
        raise HTTPException(404, "recipient not registered")
    msg_id = await run_in_threadpool(db_store_message, from_user, to_user, algo, payload)
    obj = {"id": msg_id, "from_user": from_user, "to_user": to_user, "algo": algo, "payload": payload, "created_at": datetime.utcnow().isoformat()}
    pushed = await try_push_ws(obj)
    return {"ok": True, "id": msg_id, "pushed": pushed}

@app.get("/inbox/{username}")
async def inbox(username: str, delete: Optional[bool] = True):
    items = await run_in_threadpool(db_get_undelivered, username)
    if delete:
        for m in items:
            await run_in_threadpool(db_mark_delivered, m["id"])
    return items

# --------- WebSocket ----------
@app.websocket("/ws/{username}")
async def ws_ep(ws: WebSocket, username: str):
    await ws.accept()
    async with _ws_lock:
        connected_ws[username] = ws
    try:
        # push backlog
        for m in await run_in_threadpool(db_get_undelivered, username):
            try:
                await ws.send_json({"type": "message", "message": m})
                await run_in_threadpool(db_mark_delivered, m["id"])
            except Exception:
                break
        # keep alive
        while True:
            await ws.receive_text()
    except WebSocketDisconnect:
        pass
    finally:
        async with _ws_lock:
            if connected_ws.get(username) is ws:
                del connected_ws[username]

(function(global){
  const enc = new TextEncoder(), dec = new TextDecoder();
  const toB64 = ab => btoa(String.fromCharCode(...new Uint8Array(ab)));
  const fromB64 = b64 => { const bin=atob(b64); const u8=new Uint8Array(bin.length); for(let i=0;i<bin.length;i++)u8[i]=bin.charCodeAt(i); return u8.buffer; };
  const str2ab = s => enc.encode(s); const ab2str = b => dec.decode(b);
  const pemBody = pem => pem.replace(/-----(BEGIN|END)[A-Z ]+-----/g,"").replace(/\s+/g,"");

  // IndexedDB
  const DB="anonchat_db_v1", STORE="keys";
  function openDb(){ return new Promise((res,rej)=>{ const r=indexedDB.open(DB,1); r.onupgradeneeded=()=>r.result.createObjectStore(STORE); r.onsuccess=()=>res(r.result); r.onerror=()=>rej(r.error); }); }
  async function idbPut(k,v){ const db=await openDb(); return new Promise((res,rej)=>{ const tx=db.transaction(STORE,"readwrite"); tx.objectStore(STORE).put(v,k); tx.oncomplete=()=>{db.close();res(true)}; tx.onerror=()=>{db.close();rej(tx.error)}; }); }
  async function idbGet(k){ const db=await openDb(); return new Promise((res,rej)=>{ const tx=db.transaction(STORE,"readonly"); const rq=tx.objectStore(STORE).get(k); rq.onsuccess=()=>{db.close();res(rq.result)}; rq.onerror=()=>{db.close();rej(rq.error)}; }); }

  // PBKDF2 + AES-GCM
  async function derive(pass,saltB64,iters=200000){
    const key=await crypto.subtle.importKey("raw",str2ab(pass),{name:"PBKDF2"},false,["deriveKey"]);
    return crypto.subtle.deriveKey({name:"PBKDF2",salt:fromB64(saltB64),iterations:iters,hash:"SHA-256"},key,{name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
  }
  async function seal(pkcs8, pass){ const salt=crypto.getRandomValues(new Uint8Array(16)), iv=crypto.getRandomValues(new Uint8Array(12)); const aes=await derive(pass,toB64(salt.buffer)); const ct=await crypto.subtle.encrypt({name:"AES-GCM",iv},aes,pkcs8); return {salt:toB64(salt.buffer),iv:toB64(iv.buffer),ct:toB64(ct)}; }
  async function openSeal(obj, pass){ const aes=await derive(pass,obj.salt); return crypto.subtle.decrypt({name:"AES-GCM",iv:fromB64(obj.iv)},aes,fromB64(obj.ct)); }

  // Keys
  function toPem(spki,label){ const b64=toB64(spki), lines=b64.match(/.{1,64}/g).join("\n"); return `-----BEGIN ${label}-----\n${lines}\n-----END ${label}-----\n`; }
  async function generateAndStore(passphrase=null){
    const encPair=await crypto.subtle.generateKey({name:"RSA-OAEP",modulusLength:3072,publicExponent:new Uint8Array([1,0,1]),hash:"SHA-256"},true,["encrypt","decrypt"]);
    const signPair=await crypto.subtle.generateKey({name:"RSA-PSS",modulusLength:3072,publicExponent:new Uint8Array([1,0,1]),hash:"SHA-256"},true,["sign","verify"]);
    const encPub=await crypto.subtle.exportKey("spki",encPair.publicKey), signPub=await crypto.subtle.exportKey("spki",signPair.publicKey);
    const encPriv=await crypto.subtle.exportKey("pkcs8",encPair.privateKey), signPriv=await crypto.subtle.exportKey("pkcs8",signPair.privateKey);
    const encPem=toPem(encPub,"PUBLIC KEY"), signPem=toPem(signPub,"PUBLIC KEY");
    localStorage.setItem("pub_enc",encPem); localStorage.setItem("pub_sign",signPem);
    if(passphrase){
      await idbPut("priv_enc",{secured:true,data:await seal(encPriv,passphrase)});
      await idbPut("priv_sign",{secured:true,data:await seal(signPriv,passphrase)});
      localStorage.setItem("priv_secured","1");
    } else {
      await idbPut("priv_enc",{secured:false,data:toB64(encPriv)});
      await idbPut("priv_sign",{secured:false,data:toB64(signPriv)});
      localStorage.setItem("priv_secured","0");
    }
    return {encPem, signPem};
  }
  async function importPriv(passphrase=null){
    const a=await idbGet("priv_enc"), b=await idbGet("priv_sign");
    if(!a||!b) throw new Error("Pas de clé privée locale");
    const encPkcs8 = a.secured ? await openSeal(a.data,passphrase) : fromB64(a.data);
    const signPkcs8= b.secured ? await openSeal(b.data,passphrase): fromB64(b.data);
    return {
      enc: await crypto.subtle.importKey("pkcs8",encPkcs8,{name:"RSA-OAEP",hash:"SHA-256"},true,["decrypt"]),
      sign:await crypto.subtle.importKey("pkcs8",signPkcs8,{name:"RSA-PSS",hash:"SHA-256"},true,["sign"])
    };
  }
  async function importPeerEnc(pem){ return crypto.subtle.importKey("spki",fromB64(pemBody(pem)),{name:"RSA-OAEP",hash:"SHA-256"},true,["encrypt"]); }
  async function importPeerSign(pem){ return crypto.subtle.importKey("spki",fromB64(pemBody(pem)),{name:"RSA-PSS",hash:"SHA-256"},true,["verify"]); }

  // Crypto message
  async function encryptFor(pubEncKey, plaintext){
    const aes=await crypto.subtle.generateKey({name:"AES-GCM",length:256},true,["encrypt","decrypt"]);
    const iv=crypto.getRandomValues(new Uint8Array(12));
    const ct=await crypto.subtle.encrypt({name:"AES-GCM",iv},aes,str2ab(plaintext));
    const raw=await crypto.subtle.exportKey("raw",aes);
    const wrapped=await crypto.subtle.encrypt({name:"RSA-OAEP"},pubEncKey,raw);
    return {nonce:toB64(iv.buffer), ciphertext:toB64(ct), key_wrapped:toB64(wrapped)};
  }
  async function decryptPayload(payload, passphrase=null){
    const priv=await importPriv(passphrase);
    const raw=await crypto.subtle.decrypt({name:"RSA-OAEP"},priv.enc,fromB64(payload.key_wrapped));
    const aes=await crypto.subtle.importKey("raw",raw,{name:"AES-GCM"},false,["decrypt"]);
    const pt=await crypto.subtle.decrypt({name:"AES-GCM",iv:fromB64(payload.nonce)},aes,fromB64(payload.ciphertext));
    return ab2str(pt);
  }
  async function signFields(privSign, fields){
    const json=JSON.stringify(fields,Object.keys(fields).sort(),0);
    const sig=await crypto.subtle.sign({name:"RSA-PSS",saltLength:32},privSign,str2ab(json));
    return toB64(sig);
  }
  async function verifyFields(pubSign, fields, sigB64){
    const json=JSON.stringify(fields,Object.keys(fields).sort(),0);
    return crypto.subtle.verify({name:"RSA-PSS",saltLength:32},pubSign,fromB64(sigB64),str2ab(json));
  }

  // REST & WS
  async function getJSON(u){ const r=await fetch(u); if(!r.ok) throw new Error(await r.text()); return r.json(); }
  async function postJSON(u,o){ const r=await fetch(u,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(o)}); if(!r.ok) throw new Error(await r.text()); return r.json(); }
  let WS=null, WS_USER=null;
  function openWS(serverUrl, username, onMsg){
    try{ if(WS) WS.close(); }catch(_){}
    const url=serverUrl.replace(/^http/,"ws").replace(/\/$/,"") + "/ws/" + encodeURIComponent(username);
    WS = new WebSocket(url);
    WS.onopen = ()=>{ WS_USER=username; console.log("WS open"); };
    WS.onmessage = ev => {
      try{ const obj=JSON.parse(ev.data); if(obj.type==="message"&&obj.message) onMsg(obj.message); }catch(_){}
    };
    WS.onclose = ()=>{ WS=null; WS_USER=null; };
  }

  // Public API
  async function generateAndRegister(serverUrl, username, passphrase=null){
    const {encPem, signPem} = await generateAndStore(passphrase);
    await postJSON(serverUrl.replace(/\/$/,"")+"/register", {username, pub_enc_pem: encPem, pub_sign_pem: signPem});
    openWS(serverUrl, username, (m)=>console.log("WS message", m));
    return true;
  }
  async function fetchUsers(serverUrl){
    return getJSON(serverUrl.replace(/\/$/,"")+"/users");
  }
  async function sendMessage(serverUrl, fromUser, toUser, message, passphrase=null){
    const info = await getJSON(serverUrl.replace(/\/$/,"")+"/users/"+encodeURIComponent(toUser));
    const pubEnc = await importPeerEnc(info.pub_enc_pem || info.public_key_pem);
    const enc = await encryptFor(pubEnc, message);
    const priv = await importPriv(passphrase);
    const fields = { from_user: fromUser, to_user: toUser, nonce: enc.nonce, ciphertext: enc.ciphertext, key_wrapped: enc.key_wrapped, v:"1" };
    const signature = await signFields(priv.sign, fields);
    const payload = {...fields, signature};
    await postJSON(serverUrl.replace(/\/$/,"")+"/send", {from_user:fromUser, to_user:toUser, algo:"rsa-oaep(aes-256-gcm);sig=rsa-pss-sha256;v=1", payload});
    return true;
  }
  async function pollInbox(serverUrl, username, cb, passphrase=null){
    const items = await getJSON(serverUrl.replace(/\/$/,"")+"/inbox/"+encodeURIComponent(username));
    let n=0;
    for(const it of items){
      try{
        const sender = await getJSON(serverUrl.replace(/\/$/,"")+"/users/"+encodeURIComponent(it.from_user));
        const payload = it.payload;
        if(sender.pub_sign_pem && payload.signature){
          const pubSign=await importPeerSign(sender.pub_sign_pem);
          const fields={from_user:payload.from_user||it.from_user,to_user:payload.to_user,nonce:payload.nonce,ciphertext:payload.ciphertext,key_wrapped:payload.key_wrapped,v:payload.v};
          const ok = await verifyFields(pubSign, fields, payload.signature);
          if(!ok){ cb(`[WARNING] Signature invalide id=${it.id}`); continue; }
        }
        const pt = await decryptPayload(payload, passphrase);
        cb(`[${it.from_user} → ${username}] ${pt}`); n++;
      }catch(e){ cb(`[Erreur id=${it.id}] ${e}`); }
    }
    return n;
  }
  async function exportPublicKeyPEM(){
    const p=localStorage.getItem("pub_enc"); if(!p) throw new Error("Pas de clé publique");
    return p;
  }

  global.E2EChat = { generateAndRegister, fetchUsers, sendMessage, pollInbox, exportPublicKeyPEM };
})(window);

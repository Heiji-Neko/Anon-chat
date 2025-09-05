# Anon Chat — E2E

Chat web chiffré de bout en bout (E2E). Le serveur ne voit que des blobs chiffrés.

## Tech
- Frontend : WebCrypto (AES-GCM + RSA-OAEP + RSA-PSS), IndexedDB + passphrase
- Backend : FastAPI, SQLAlchemy, WebSocket
- DB : PostgreSQL (Docker)
- TLS : Nginx + Let's Encrypt

## Déploiement rapide (Ubuntu/Debian)
```bash
sudo apt update
sudo apt install -y git
git clone https://github.com/Heiji-Neko/Anon-chat.git
cd Anon-chat/scripts
chmod +x install_e2e_chat_git_https.sh
sudo ./install_e2e_chat_git_https.sh

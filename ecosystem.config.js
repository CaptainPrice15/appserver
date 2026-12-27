module.exports = {
  apps: [{
    name: 'stealth-chat-server',
    script: 'server.js',
    exec_mode: 'fork',
    instances: 1,
    autorestart: true,
    watch: false,
    max_memory_restart: '450M',
    env: {
      NODE_ENV: 'production',
      PORT: 8080,
      TURN_HOST: process.env.TURN_HOST || 'stealth-chat.duckdns.org',
      TURN_UDP_PORT: process.env.TURN_UDP_PORT || '3478',
      TURN_TLS_PORT: process.env.TURN_TLS_PORT || '5349',
      TURN_TTL_SECONDS: process.env.TURN_TTL_SECONDS || '3600'
      // TURN_SECRET is loaded automatically from .env by server.js (never commit real secrets)
    }
  }]
};

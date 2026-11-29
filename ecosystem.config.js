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
      PORT: 8080
    }
  }]
};

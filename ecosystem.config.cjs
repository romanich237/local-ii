module.exports = { apps: [{
  name: 'cyxapuk-ai',
  cwd: __dirname,
  script: 'backend/index.js',
  interpreter: '/opt/cyxapuk-node/bin/node',
  node_args: '--env-file=.env',
  instances: 1,
  autorestart: true,
  max_memory_restart: '180M',
  kill_timeout: 12000,
  time: true,
  env: { NODE_ENV: 'production' }
}] };

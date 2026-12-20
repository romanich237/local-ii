import net from 'node:net';
import { randomInt } from 'node:crypto';
function check(port) {
  return new Promise(resolve => {
    const server = net.createServer();
    server.once('error',()=>resolve(false));
    server.listen({port,host:'0.0.0.0',exclusive:true},()=>server.close(()=>resolve(true)));
  });
}
const excluded = new Set(process.argv.slice(3).map(Number));
if(process.argv[2]==='random'){
  for(let i=0;i<150;i++){
    const p=randomInt(10000,60001);
    if(!excluded.has(p)&&await check(p)){console.log(p);process.exit(0);}
  }
  process.exitCode=1;
}else{
  const p=Number(process.argv[2]);
  if(!Number.isInteger(p)||p<1024||p>65535||excluded.has(p)||!await check(p))process.exitCode=1;
}

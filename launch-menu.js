'use strict';
const {createInterface}=require('node:readline/promises');
const {execFile}=require('node:child_process');
const path=require('node:path');
const os=require('node:os');

function defaultState(env=process.env) {
	const base=env.LOCALAPPDATA;
	return path.join(base && path.isAbsolute(base) ? base : path.join(os.homedir(),'AppData','Local'), 'ARK-Patcher-State');
}

async function choose(state,input=process.stdin,output=process.stdout) {
	const rl=createInterface({input,output});
	try {
		output.write('\n=== Actualizador de ARK: Survival Ascended ===\n');
		output.write('Archivos temporales y recuperación: '+state+'\n\n');
		output.write('1. Comprobar el espacio (sin cambiar el juego)\n2. Actualizar o reanudar ARK\n0. Salir\n');
		const option=(await rl.question('\nElige 1, 2 o 0: ')).trim();
		if (option==='1') return ['check','2399830'];
		if (option!=='2') return [];
		output.write('\nCierra ARK y Steam. Deja ambos cerrados hasta que termine.\n');
		output.write('La actualización escribe en los archivos del juego. Se respaldan las partidas, no el juego completo.\n');
		const answer=(await rl.question('¿Continuar? [s/N]: ')).trim().toLowerCase();
		return answer==='s' ? ['apply','2399830'] : [];
	} finally { rl.close(); }
}

async function pause() {
	const rl=createInterface({input:process.stdin,output:process.stdout});
	try { await rl.question('\nPulsa Enter para cerrar.'); }
	finally { rl.close(); }
}

function openQr(url) {
	const u=new URL(url);
	if (u.protocol!=='http:' || u.hostname!=='127.0.0.1' || !u.port ||
		!/^[\/][a-f0-9-]{36}$/.test(u.pathname) || u.username || u.password || u.search || u.hash) return;
	execFile(path.join(process.env.SystemRoot || 'C:\\Windows','explorer.exe'),[u.href],{windowsHide:true},()=>{});
}

module.exports={defaultState,choose,pause,openQr};

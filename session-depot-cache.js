'use strict';

// steam-user calls getDepotDecryptionKey for each CDN chunk. With disk
// persistence disabled, coalesce lookups in memory for this login only.
function cacheDepotKeys(client) {
	const request = client.getDepotDecryptionKey.bind(client);
	const pending = new Map();
	const clear = () => pending.clear();
	client.on('disconnected', clear);
	client.on('loggedOn', clear);
	client.getDepotDecryptionKey = (app, depot, callback) => {
		const id = Number(app) + ':' + Number(depot);
		let result = pending.get(id);
		if (!result) {
			result = Promise.resolve().then(() => request(app, depot)).catch(error => {
				if (pending.get(id) === result) pending.delete(id);
				throw error;
			});
			pending.set(id, result);
		}
		if (typeof callback === 'function') {
			result.then(({key}) => callback(null, key), error => callback(error));
			return;
		}
		return result;
	};
	return clear;
}
module.exports = {cacheDepotKeys};

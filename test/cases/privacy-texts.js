'use strict';

/* No plant ids in the log of a token sync, and short error texts in every language. */

const fs = require('node:fs');
const path = require('node:path');
const requireStubbed = require('../stubs');

const ROOT = path.join(__dirname, '..', '..');

const tokenSync = (t) => {
  class OAuth2App {

    saveOAuth2Client() {}

  }
  class SimpleClass {}
  const App = requireStubbed(path.join(ROOT, 'app.js'), {
    homey: { SimpleClass, env: {} },
    'homey-oauth2app': {
      OAuth2App, OAuth2Client: class {}, OAuth2Error: Error, OAuth2Token: class {},
    },
  });
  const app = Object.create(App.prototype);
  const lines = [];
  const plants = ['5123456', '5123457'];
  Object.assign(app, {
    log: (...args) => lines.push(args.join(' ')),
    error: (...args) => lines.push(args.join(' ')),
    getSavedOAuth2Sessions: () => ({ other: { configId: 'eu', token: { auth_ps_list: plants } } }),
    hasOAuth2Client: () => false,
    homey: { settings: { set() {} } },
  });
  app.saveOAuth2Client({ configId: 'eu', sessionId: 'mine', client: { getToken: () => ({ access_token: 'x', auth_ps_list: plants }) } });
  t.eq(lines.filter((line) => line.includes('2 plants')).length, 2, 'a token sync logs the number of plants');
  t.ok(!plants.some((id) => lines.join().includes(id)), 'and not their ids');
};

const texts = (t) => {
  for (const file of fs.readdirSync(path.join(ROOT, 'locales'))) {
    const { errors } = JSON.parse(fs.readFileSync(path.join(ROOT, 'locales', file), 'utf8'));
    for (const key of ['modbusNoConnection', 'limitWrites']) {
      t.ok(!/[.!?]\s/.test(errors[key]) && !/modbus/i.test(errors[key]), `${file} ${key}: one sentence, no jargon`);
    }
    t.ok(errors.limitWrites.includes('__count__'), `${file} limitWrites: names the maximum`);
  }
};

module.exports = async (t) => {
  tokenSync(t);
  texts(t);
};

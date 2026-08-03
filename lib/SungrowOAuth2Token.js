/* eslint-disable camelcase */

'use strict';

const { OAuth2Token } = require('homey-oauth2app');

class SungrowOAuth2Token extends OAuth2Token {

  constructor({
    access_token, refresh_token, token_type, expires_in, auth_ps_list, access_token_expires_at,
  }) {
    super({
      access_token, refresh_token, token_type, expires_in,
    });
    this.auth_ps_list = auth_ps_list || null;
    this.access_token_expires_at = access_token_expires_at || (expires_in ? Date.now() + (expires_in * 1000) : null);
  }

  isExpired() {
    if (!this.access_token_expires_at) return false;
    return Date.now() > (this.access_token_expires_at - 5 * 60 * 1000);
  }

  toJSON() {
    return {
      ...super.toJSON(),
      auth_ps_list: this.auth_ps_list,
      access_token_expires_at: this.access_token_expires_at,
    };
  }

}

module.exports = SungrowOAuth2Token;


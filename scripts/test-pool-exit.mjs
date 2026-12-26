// Tests only, loaded with `--import` by the test scripts (TESTSPEED). A pool keeps an idle connection for 10 s, and that
// socket keeps a finished test file's process alive. allowExitOnIdle unrefs only idle connections: nothing is closed
// early and nothing is forced to exit, so a client never released, an open server or a timer still hangs, and work
// still in flight is still waited for and still fails. The product's own pool settings are untouched.
import { createRequire } from 'node:module'
import { URL } from 'node:url'

const db = createRequire(new URL('../packages/db/package.json', import.meta.url))
const Pool = createRequire(db.resolve('pg'))('pg-pool')
const connect = Pool.prototype.connect
Pool.prototype.connect = function (callback) {
  this.options.allowExitOnIdle = true
  return connect.call(this, callback)
}

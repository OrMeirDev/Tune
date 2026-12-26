'use strict';
// Required before Electron initialization, windows, service or disk operations. Hooks remain
// empty: installer callbacks are time-bounded/noninteractive and must never perform elevation.
require('velopack').VelopackApp.build().setAutoApplyOnStartup(false).run();
require('./main.cjs');

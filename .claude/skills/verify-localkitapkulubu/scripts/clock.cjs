// Preloaded by verify.mjs into the test server only. A request carrying `x-verify-clock-offset: <ms>` sees the server
// clock moved by that much; every other request keeps real time, so specs can run side by side.
const { AsyncLocalStorage } = require("node:async_hooks");
const { Server } = require("node:http");

const offset = new AsyncLocalStorage();
const realNow = Date.now;
Date.now = () => realNow() + (offset.getStore() ?? 0);
const ShiftedDate = new Proxy(Date, { construct: (target, args, newTarget) => Reflect.construct(target, args.length ? args : [target.now()], newTarget) });
Date.prototype.constructor = ShiftedDate;
globalThis.Date = ShiftedDate;

const emit = Server.prototype.emit;
Server.prototype.emit = function (event, ...args) {
  const shift = event === "request" ? Number(args[0].headers["x-verify-clock-offset"]) : 0;
  return shift ? offset.run(shift, () => emit.call(this, event, ...args)) : emit.call(this, event, ...args);
};

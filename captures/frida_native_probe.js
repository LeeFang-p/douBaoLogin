const targets = /ttboringssl|sscronet|boringssl|libssl|libcrypto/i;

Process.enumerateModules().forEach(function (m) {
  if (!targets.test(m.name)) return;
  console.log("MODULE " + m.name + " base=" + m.base + " size=" + m.size);
  try {
    const exps = Module.enumerateExports(m.name);
    exps.forEach(function (e) {
      if (/verify|cert|ssl_ctx_set|ssl_set|handshake/i.test(e.name)) {
        console.log("  EXP " + e.name + " " + e.address + " type=" + e.type);
      }
    });
  } catch (e) {
    console.log("  enumerateExports failed: " + e);
  }
});

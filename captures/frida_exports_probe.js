// Probe available Module APIs in Frida 17 emulated realm
console.log('Module keys:', Object.keys(Module).join(', '));

function listExports(libName) {
  var mod = null;
  try { mod = Process.findModuleByName(libName); } catch (e) {}
  if (!mod) { console.log('NO MODULE ' + libName); return; }
  console.log('MODULE ' + libName + ' base=' + mod.base);

  var exps = null;
  try {
    if (typeof Module.enumerateExportsSync === 'function') {
      exps = Module.enumerateExportsSync(libName);
    } else if (typeof mod.enumerateExports === 'function') {
      exps = mod.enumerateExports();
    } else if (typeof Module.enumerateExports === 'function') {
      exps = Module.enumerateExports(libName);
    } else if (typeof Module.getExports === 'function') {
      exps = Module.getExports(libName);
    }
  } catch (e) {
    console.log('  enum error: ' + e);
  }

  if (!exps) { console.log('  no working export API'); return; }
  console.log('  exports count: ' + exps.length);
  exps.forEach(function (e) {
    var name = e.name || '';
    if (/verify|cert|ssl|ctx|pinning|trust|check/i.test(name)) {
      console.log('  EXP ' + name + ' @ ' + (e.address || e.location || ''));
    }
  });
}

['libttboringssl.so', 'libsscronet.so'].forEach(listExports);

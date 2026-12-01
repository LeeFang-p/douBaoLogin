/*
 * Feishu/TTNet TLS bypass - SAFE version for houdini emulated realm.
 * Only modifies integer mode args; no guest pointer writes.
 * Run: frida -U -p <PID> --realm emulated -l frida_ttnet_bypass_safe.js
 */
'use strict';

var hooked = 0;
function ok(m) { console.log('[+] ' + m); hooked++; }
function skip(m) { console.log('[-] ' + m); }

function findAddr(lib, name) {
  try {
    var mod = Process.findModuleByName(lib);
    if (!mod) return null;
    var exps = null;
    if (typeof Module.enumerateExportsSync === 'function') {
      exps = Module.enumerateExportsSync(lib);
    } else if (typeof mod.enumerateExports === 'function') {
      exps = mod.enumerateExports();
    }
    if (!exps) return null;
    for (var i = 0; i < exps.length; i++) {
      if (exps[i].name === name) return exps[i].address;
    }
  } catch (e) {}
  return null;
}

function hookNamed(lib, name, handlers) {
  var addr = findAddr(lib, name);
  if (!addr) { skip(name + ' not found'); return; }
  try {
    Interceptor.attach(addr, handlers);
    ok(name + ' @ ' + addr);
  } catch (e) { skip(name + ' failed: ' + e); }
}

var BSSL = 'libttboringssl.so';

// SSL_CTX_set_verify(ctx, mode, callback): force SSL_VERIFY_NONE = 0
hookNamed(BSSL, 'SSL_CTX_set_verify', {
  onEnter: function (args) {
    if (args[1].toInt32() !== 0) {
      console.log('  [bssl] SSL_CTX_set_verify ' + args[1].toInt32() + ' -> 0');
      args[1] = ptr(0);
    }
  }
});

// SSL_set_verify(ssl, mode, callback): force 0
hookNamed(BSSL, 'SSL_set_verify', {
  onEnter: function (args) {
    if (args[1].toInt32() !== 0) {
      console.log('  [bssl] SSL_set_verify ' + args[1].toInt32() + ' -> 0');
      args[1] = ptr(0);
    }
  }
});

// custom verify: mode -> 0
hookNamed(BSSL, 'SSL_CTX_set_custom_verify', {
  onEnter: function (args) { if (args[1].toInt32() !== 0) args[1] = ptr(0); }
});
hookNamed(BSSL, 'SSL_set_custom_verify', {
  onEnter: function (args) { if (args[1].toInt32() !== 0) args[1] = ptr(0); }
});

// SSL_get_verify_result(): return X509_V_OK = 0
hookNamed(BSSL, 'SSL_get_verify_result', {
  onLeave: function (ret) {
    if (ret.toInt32() !== 0) {
      console.log('  [bssl] SSL_get_verify_result ' + ret.toInt32() + ' -> 0');
      ret.replace(0);
    }
  }
});

// SSL_CTX_set1_verify_cert_store / SSL_set1_verify_cert_store:
// log if called (do not touch pointers)
hookNamed(BSSL, 'SSL_CTX_set1_verify_cert_store', {
  onEnter: function () { console.log('  [bssl] SSL_CTX_set1_verify_cert_store called'); }
});

// Cronet: only force the boolean flag, no pointer writes
var CRONET = 'libsscronet.so';
hookNamed(CRONET, 'Cronet_EngineParams_enable_public_key_pinning_bypass_for_local_trust_anchors_set', {
  onEnter: function (args) {
    try { args[1] = ptr(1); } catch (e) {}
  }
});

console.log('\n=== SAFE TLS bypass ready: ' + hooked + ' hook(s) ===');

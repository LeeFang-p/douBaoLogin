/*
 * Feishu/TTNet native TLS bypass via Frida EMULATED realm (houdini ARM64 translation).
 * Target: libttboringssl.so + libsscronet.so
 * Run: frida -U -p <PID> --realm emulated -l frida_ttnet_bypass.js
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
  if (!addr) { skip(name + ' not found in ' + lib); return; }
  try {
    Interceptor.attach(addr, handlers);
    ok(name + ' @ ' + addr);
  } catch (e) {
    skip(name + ' hook failed: ' + e);
  }
}

// ---- libttboringssl.so: force SSL_VERIFY_NONE ----
var BSSL = 'libttboringssl.so';

// SSL_CTX_set_verify(ctx, mode, callback) -> mode = 0
hookNamed(BSSL, 'SSL_CTX_set_verify', {
  onEnter: function (args) {
    if (args[1].toInt32() !== 0) {
      console.log('  SSL_CTX_set_verify: mode ' + args[1].toInt32() + ' -> 0');
      args[1] = ptr(0);
    }
  }
});

// SSL_set_verify(ssl, mode, callback) -> mode = 0
hookNamed(BSSL, 'SSL_set_verify', {
  onEnter: function (args) {
    if (args[1].toInt32() !== 0) {
      console.log('  SSL_set_verify: mode ' + args[1].toInt32() + ' -> 0');
      args[1] = ptr(0);
    }
  }
});

// SSL_CTX_set_custom_verify(ctx, mode, callback) -> mode = 0
hookNamed(BSSL, 'SSL_CTX_set_custom_verify', {
  onEnter: function (args) {
    if (args[1].toInt32() !== 0) {
      console.log('  SSL_CTX_set_custom_verify: mode ' + args[1].toInt32() + ' -> 0');
      args[1] = ptr(0);
    }
  }
});

// SSL_set_custom_verify(ssl, mode, callback) -> mode = 0
hookNamed(BSSL, 'SSL_set_custom_verify', {
  onEnter: function (args) {
    if (args[1].toInt32() !== 0) {
      console.log('  SSL_set_custom_verify: mode ' + args[1].toInt32() + ' -> 0');
      args[1] = ptr(0);
    }
  }
});

// SSL_get_verify_result() -> X509_V_OK (0)
hookNamed(BSSL, 'SSL_get_verify_result', {
  onLeave: function (ret) {
    if (ret.toInt32() !== 0) {
      console.log('  SSL_get_verify_result: ' + ret.toInt32() + ' -> 0');
      ret.replace(0);
    }
  }
});

// SSL_CTX_set1_verify_cert_store / SSL_set1_verify_cert_store - log only
// (could be used to inject our CA, but VERIFY_NONE should be enough)

// ---- libsscronet.so: Cronet cert verifier bypass ----
var CRONET = 'libsscronet.so';

// Cronet_CertVerify_DoVerify(params, result) -> result set to success
// Signature: void Cronet_CertVerify_DoVerify(void* params, void* result)
// We override the result struct's first byte(s) to success on leave.
// Common Cronet VerifyResult: enum net::CertVerifyStatus (0 = OK)
hookNamed(CRONET, 'Cronet_CertVerify_DoVerify', {
  onEnter: function (args) {
    this.result = args[1];
    try { console.log('  Cronet_CertVerify_DoVerify called'); } catch (e) {}
  },
  onLeave: function (ret) {
    try {
      if (this.result && !this.result.isNull()) {
        // CertVerifyResult layout: first field often 'status' (int)
        this.result.writeU32(0);
      }
    } catch (e) {}
  }
});

hookNamed(CRONET, 'Cronet_CertVerify_DoVerifyV2', {
  onEnter: function (args) { this.result = args[1]; },
  onLeave: function (ret) {
    try {
      if (this.result && !this.result.isNull()) this.result.writeU32(0);
    } catch (e) {}
  }
});

// Cronet_EngineParams_enable_public_key_pinning_bypass_for_local_trust_anchors_set
// Try to force pinning bypass too
hookNamed(CRONET, 'Cronet_EngineParams_enable_public_key_pinning_bypass_for_local_trust_anchors_set', {
  onEnter: function (args) {
    try { args[1] = ptr(1); } catch (e) {}
  }
});

// ---- Java layer (in emulated realm Java may still work) ----
try {
  Java.perform(function () {
    try {
      var TMI = Java.use('com.android.org.conscrypt.TrustManagerImpl');
      TMI.checkTrustedRecursive.implementation = function () {
        return Java.use('java.util.ArrayList').$new();
      };
      ok('Java TrustManagerImpl.checkTrustedRecursive');
    } catch (e) { skip('Java TMI: ' + e.message); }
    try {
      var CP = Java.use('okhttp3.CertificatePinner');
      CP.check.overloads.forEach(function (ov) { ov.implementation = function () {}; });
      ok('Java OkHttp CertificatePinner.check');
    } catch (e) { skip('Java pinner: ' + e.message); }
  });
} catch (e) { skip('Java.perform: ' + e.message); }

console.log('\n=== TTNet TLS bypass ready: ' + hooked + ' native hook(s) ===');

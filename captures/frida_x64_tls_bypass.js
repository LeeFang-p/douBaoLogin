/*
 * x86_64 native TLS verification bypass for Feishu/Lark (BoringSSL based).
 * Usage: frida -U -f com.ss.android.lark -l frida_x64_tls_bypass.js
 */

'use strict';

var hooked = 0;

function ok(msg) { console.log('[+] ' + msg); hooked++; }
function skip(msg) { console.log('[-] ' + msg); }

// --- Java layer: catch common TrustManager / pinner checks ---
Java.perform(function () {
  try {
    var TMI = Java.use('com.android.org.conscrypt.TrustManagerImpl');
    if (TMI.checkTrustedRecursive) {
      TMI.checkTrustedRecursive.implementation = function () {
        return Java.use('java.util.ArrayList').$new();
      };
      ok('TrustManagerImpl.checkTrustedRecursive');
    }
  } catch (e) { skip('TrustManagerImpl: ' + e.message); }

  try {
    var CP = Java.use('okhttp3.CertificatePinner');
    CP.check.overloads.forEach(function (ov) { ov.implementation = function () {}; });
    ok('OkHttp3.CertificatePinner.check');
  } catch (e) { skip('OkHttp CertificatePinner: ' + e.message); }

  try {
    var HNV = Java.use('okhttp3.internal.tls.OkHostnameVerifier');
    HNV.verify.overloads.forEach(function (ov) { ov.implementation = function () { return true; }; });
    ok('OkHostnameVerifier.verify');
  } catch (e) { skip('OkHostnameVerifier: ' + e.message); }

  try {
    var X509 = Java.use('javax.net.ssl.X509TrustManager');
    X509.checkServerTrusted.implementation = function () {};
    ok('X509TrustManager.checkServerTrusted');
  } catch (e) { skip('X509TrustManager: ' + e.message); }
});

// --- Native layer: target x86_64 BoringSSL verification functions ---
var targetLibs = [
  'libttboringssl.so',
  'libboringssl.so',
  'libssl.so',
  'libsscronet.so',
  'libcronet.so',
  'libnettle.so'
];

function hookExport(libName, expName, hookFn, label) {
  try {
    var addr = Module.findExportByName(libName, expName);
    if (!addr) return false;
    Interceptor.attach(addr, hookFn);
    ok(label + ' @ ' + libName + '!' + expName);
    return true;
  } catch (e) {
    skip(label + ' failed: ' + e.message);
    return false;
  }
}

// SSL_CTX_set_verify(ctx, mode, callback) -> mode = SSL_VERIFY_NONE (0)
var onSetVerify = {
  onEnter: function (args) {
    if (args[1].toInt32() !== 0) {
      args[1] = ptr(0);
      console.log('  [native] SSL_CTX_set_verify mode -> 0');
    }
  }
};

// ssl_verify_cert_chain(ssl, certs) -> return 1 (success)
var onVerifyChain = {
  onLeave: function (ret) {
    if (ret.toInt32() !== 1) {
      ret.replace(1);
      console.log('  [native] ssl_verify_cert_chain -> 1');
    }
  }
};

// SSL_get_verify_result(ssl) -> X509_V_OK (0)
var onGetVerifyResult = {
  onLeave: function (ret) {
    if (ret.toInt32() !== 0) {
      ret.replace(0);
      console.log('  [native] SSL_get_verify_result -> 0');
    }
  }
};

targetLibs.forEach(function (lib) {
  // Check if module is loaded
  var mod = null;
  try { mod = Process.findModuleByName(lib); } catch (e) {}
  if (!mod) return;

  console.log('[module] ' + lib + ' base=' + mod.base + ' size=' + mod.size);

  hookExport(lib, 'SSL_CTX_set_verify', onSetVerify, 'SSL_CTX_set_verify');
  hookExport(lib, 'SSL_set_verify', onSetVerify, 'SSL_set_verify');
  hookExport(lib, 'ssl_verify_cert_chain', onVerifyChain, 'ssl_verify_cert_chain');
  hookExport(lib, 'SSL_get_verify_result', onGetVerifyResult, 'SSL_get_verify_result');

  // Custom verify callbacks (BoringSSL newer API)
  hookExport(lib, 'SSL_CTX_set_custom_verify', {
    onEnter: function (args) {
      args[1] = ptr(0);
      console.log('  [native] SSL_CTX_set_custom_verify mode -> 0');
    }
  }, 'SSL_CTX_set_custom_verify');

  hookExport(lib, 'SSL_set_custom_verify', {
    onEnter: function (args) { args[1] = ptr(0); }
  }, 'SSL_set_custom_verify');

  // X509 verification callback
  hookExport(lib, 'X509_verify_cert', onVerifyChain, 'X509_verify_cert');
});

// Hook dlopen to catch libs loaded later
try {
  var dlopen = Module.findExportByName(null, 'android_dlopen_ext');
  if (!dlopen) dlopen = Module.findExportByName(null, 'dlopen');
  if (dlopen) {
    Interceptor.attach(dlopen, {
      onEnter: function (args) {
        this.path = args[0].readCString();
      },
      onLeave: function () {
        if (!this.path) return;
        var matched = targetLibs.some(function (lib) {
          return this.path.indexOf(lib) !== -1;
        }, this);
        if (matched) {
          console.log('[dlopen] ' + this.path + ' -> re-checking exports');
          // Re-run hooks after short delay would be ideal;
          // for now log so we know what loaded.
        }
      }
    });
    ok('android_dlopen_ext monitor');
  }
} catch (e) {
  skip('dlopen hook: ' + e.message);
}

console.log('\n=== TLS bypass ready: ' + hooked + ' hook(s) active ===');

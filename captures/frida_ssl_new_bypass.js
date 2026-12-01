/*
 * Force SSL_VERIFY_NONE on every newly created SSL object.
 * Works when attaching to an already-running houdini process:
 * instead of hooking SSL_CTX_set_verify (already called at startup),
 * hook SSL_new and call SSL_set_verify(ssl, 0, NULL) on each new SSL.
 *
 * Run: frida -U -p <PID> --realm emulated -l frida_ssl_new_bypass.js
 */
'use strict';

function findAddr(lib, name) {
  try {
    var mod = Process.findModuleByName(lib);
    if (!mod) return null;
    var exps = null;
    if (typeof Module.enumerateExportsSync === 'function') exps = Module.enumerateExportsSync(lib);
    else if (typeof mod.enumerateExports === 'function') exps = mod.enumerateExports();
    if (!exps) return null;
    for (var i = 0; i < exps.length; i++) if (exps[i].name === name) return exps[i].address;
  } catch (e) {}
  return null;
}

var BSSL = 'libttboringssl.so';
var sslNewAddr = findAddr(BSSL, 'SSL_new');
var sslSetVerifyAddr = findAddr(BSSL, 'SSL_set_verify');
var sslGetVerifyResultAddr = findAddr(BSSL, 'SSL_get_verify_result');

console.log('SSL_new=' + sslNewAddr);
console.log('SSL_set_verify=' + sslSetVerifyAddr);
console.log('SSL_get_verify_result=' + sslGetVerifyResultAddr);

if (!sslNewAddr || !sslSetVerifyAddr) {
  console.log('[-] required symbols missing');
} else {
  // NativeFunction signature: void SSL_set_verify(SSL *ssl, int mode, void *cb)
  var SSL_set_verify = new NativeFunction(sslSetVerifyAddr, 'void', ['pointer', 'int', 'pointer']);
  var count = 0;

  Interceptor.attach(sslNewAddr, {
    onLeave: function (ret) {
      var ssl = ret;
      if (ssl.isNull()) return;
      try {
        SSL_set_verify(ssl, 0, ptr(0));  // SSL_VERIFY_NONE
        count++;
        if (count <= 5 || count % 20 === 0) {
          console.log('[+] SSL_new #' + count + ' -> SSL_set_verify(ssl, 0, NULL)');
        }
      } catch (e) {
        console.log('[-] SSL_set_verify call failed: ' + e);
      }
    }
  });
  console.log('[+] SSL_new hook installed');
}

// Also force SSL_get_verify_result to return OK
if (sslGetVerifyResultAddr) {
  Interceptor.attach(sslGetVerifyResultAddr, {
    onLeave: function (ret) {
      if (ret.toInt32() !== 0) ret.replace(0);
    }
  });
  console.log('[+] SSL_get_verify_result -> 0');
}

console.log('=== ssl_new bypass ready ===');

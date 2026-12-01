/*
 * Author: VICHHKA
 * Source: https://gist.github.com/vichhka-git/6aa3332c1c70262020176b309a83ecc4
 *
 * Android Multiple Pinning Bypass for Frida
 * Usage: frida -U -f com.example.app -l flutter-ssl-pinning-bypass.js
 *
 * Covers 30+ bypass targets:
 *   Java: TrustManagerImpl, OkHttp3, OkHttp2 (Squareup), Trustkit,
 *         Conscrypt, Apache, Appcelerator, Fabric, Netty, CWAC-Netsecurity,
 *         IBM MobileFirst/WorkLight, PhoneGap, Chromium Cronet,
 *         Flutter plugins, WebViewClient, Cordova, Boye,
 *         Appmattus CT, NetworkSecurityConfig
 *   Native: OpenSSL/BoringSSL SSL_CTX_set_verify
 *   Flutter: libflutter.so pattern-based + offset-based bypass
 */

'use strict';

const C = {
    cyan:   '\x1b[36m',
    green:  '\x1b[32m',
    yellow: '\x1b[33m',
    reset:  '\x1b[0m',
};

const ok   = (s) => console.log(C.green  + '  [+] ' + s + C.reset);
const skip = (s) => console.log(C.yellow + '  [-] ' + s + C.reset);

let hooked = 0;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Build a java.util.ArrayList from a Frida-wrapped Java array.
 * Arrays.asList() fails on Frida cert chain proxies — iterate manually instead.
 */
function toList(javaArray) {
    const list = Java.use('java.util.ArrayList').$new();
    if (javaArray) {
        for (let i = 0; i < javaArray.length; i++) list.add(javaArray[i]);
    }
    return list;
}

/**
 * Smart trust hook: inspects return type per overload and returns the
 * correct value — List, boolean, or void — without crashing OkHttp.
 */
function hookTrust(className, methodName, label) {
    try {
        Java.use(className)[methodName].overloads.forEach(function(ov) {
            ov.implementation = function() {
                const r = ov.returnType.className;
                if (r === 'java.util.List') return toList(arguments[0]);
                if (r === 'boolean')        return true;
            };
        });
        hooked++;
        ok(label);
    } catch(e) { skip(label); }
}

/** Hook all overloads as void (no-op). */
function hookVoid(className, methodName, label) {
    try {
        Java.use(className)[methodName].overloads.forEach(function(ov) {
            ov.implementation = function() {};
        });
        hooked++;
        ok(label);
    } catch(e) { skip(label); }
}

/** Hook all overloads to return true. */
function hookBool(className, methodName, label) {
    try {
        Java.use(className)[methodName].overloads.forEach(function(ov) {
            ov.implementation = function() { return true; };
        });
        hooked++;
        ok(label);
    } catch(e) { skip(label); }
}

// ---------------------------------------------------------------------------
// Java hooks
// ---------------------------------------------------------------------------

Java.perform(function() {

    console.log(C.cyan + '\n[SSL Pinning Bypass] Starting Java hooks...' + C.reset);

    // -----------------------------------------------------------------------
    // 1. TrustManagerImpl
    // -----------------------------------------------------------------------
    try {
        const TMI = Java.use('com.android.org.conscrypt.TrustManagerImpl');

        try {
            TMI.verifyChain.overload(
                'java.security.cert.X509Certificate',
                '[Ljava.security.cert.X509Certificate;',
                'java.lang.String', 'java.lang.String', 'java.lang.String', 'boolean'
            ).implementation = function(cert, chain) { return toList(chain); };
            hooked++; ok('TrustManagerImpl.verifyChain (sig1)');
        } catch(e) { skip('TrustManagerImpl.verifyChain (sig1)'); }

        try {
            TMI.verifyChain.overload(
                '[Ljava.security.cert.X509Certificate;',
                '[B', '[B', 'java.lang.String', 'boolean'
            ).implementation = function(chain) { return toList(chain); };
            hooked++; ok('TrustManagerImpl.verifyChain (sig2)');
        } catch(e) { skip('TrustManagerImpl.verifyChain (sig2)'); }

        try {
            TMI.checkTrustedRecursive.implementation = function() {
                return Java.use('java.util.ArrayList').$new();
            };
            hooked++; ok('TrustManagerImpl.checkTrustedRecursive');
        } catch(e) { skip('TrustManagerImpl.checkTrustedRecursive'); }

    } catch(e) { skip('TrustManagerImpl (class not found)'); }

    // -----------------------------------------------------------------------
    // 2. OkHttp3 CertificatePinner
    // -----------------------------------------------------------------------
    try {
        Java.use('okhttp3.CertificatePinner').check.overloads.forEach(function(ov) {
            ov.implementation = function() {};
        });
        hooked++; ok('OkHttp3 CertificatePinner.check');
    } catch(e) { skip('OkHttp3 CertificatePinner.check'); }

    try {
        Java.use('okhttp3.CertificatePinner')['check$okhttp'].implementation = function() {};
        hooked++; ok('OkHttp3 CertificatePinner.check$okhttp');
    } catch(e) { skip('OkHttp3 CertificatePinner.check$okhttp'); }

    // -----------------------------------------------------------------------
    // 2b. OkHttp3 CertificateChainCleaner
    //     Critical fix: must return a real ArrayList, not Arrays.asList()
    // -----------------------------------------------------------------------
    try {
        Java.use('okhttp3.internal.platform.android.AndroidCertificateChainCleaner')
            .clean.overloads.forEach(function(ov) {
                ov.implementation = function(chain) { return toList(chain); };
            });
        hooked++; ok('AndroidCertificateChainCleaner.clean');
    } catch(e) { skip('AndroidCertificateChainCleaner.clean'); }

    try {
        Java.use('okhttp3.internal.tls.BasicCertificateChainCleaner')
            .clean.overloads.forEach(function(ov) {
                ov.implementation = function(chain) { return toList(chain); };
            });
        hooked++; ok('BasicCertificateChainCleaner.clean');
    } catch(e) { skip('BasicCertificateChainCleaner.clean'); }

    // -----------------------------------------------------------------------
    // 3. OkHttp3 HostnameVerifier
    // -----------------------------------------------------------------------
    hookBool('okhttp3.internal.tls.OkHostnameVerifier', 'verify', 'OkHttp3 OkHostnameVerifier.verify');

    // -----------------------------------------------------------------------
    // 4. Trustkit
    // -----------------------------------------------------------------------
    hookBool('com.datatheorem.android.trustkit.pinning.OkHostnameVerifier',  'verify',             'Trustkit OkHostnameVerifier');
    hookVoid('com.datatheorem.android.trustkit.pinning.PinningTrustManager', 'checkServerTrusted', 'Trustkit PinningTrustManager');

    // -----------------------------------------------------------------------
    // 5. Squareup OkHttp v2
    // -----------------------------------------------------------------------
    hookVoid('com.squareup.okhttp.CertificatePinner',                'check',  'Squareup CertificatePinner');
    hookBool('com.squareup.okhttp.internal.tls.OkHostnameVerifier',  'verify', 'Squareup OkHostnameVerifier');

    // -----------------------------------------------------------------------
    // 6. Conscrypt
    // -----------------------------------------------------------------------
    hookVoid('com.android.org.conscrypt.ConscryptEngine',         'verifyCertificateChain', 'ConscryptEngine.verifyCertificateChain');
    hookVoid('com.android.org.conscrypt.Platform',                'checkServerTrusted',     'Conscrypt Platform.checkServerTrusted');
    hookVoid('com.android.org.conscrypt.OpenSSLSocketImpl',       'verifyCertificateChain', 'Conscrypt OpenSSLSocketImpl');
    hookVoid('com.android.org.conscrypt.OpenSSLEngineSocketImpl', 'verifyCertificateChain', 'Conscrypt OpenSSLEngineSocketImpl');
    hookBool('com.android.org.conscrypt.CertPinManager',          'isChainValid',           'Conscrypt CertPinManager.isChainValid');
    hookBool('com.android.org.conscrypt.CertPinManager',          'checkChainPinning',      'Conscrypt CertPinManager.checkChainPinning');

    // -----------------------------------------------------------------------
    // 6b. Network Security Config  (List-returning overloads handled by hookTrust)
    // -----------------------------------------------------------------------
    hookTrust('android.security.net.config.NetworkSecurityTrustManager', 'checkServerTrusted', 'NetworkSecurityTrustManager.checkServerTrusted');
    hookTrust('android.security.net.config.RootTrustManager',            'checkServerTrusted', 'RootTrustManager.checkServerTrusted');

    // -----------------------------------------------------------------------
    // 7. CWAC-Netsecurity
    // -----------------------------------------------------------------------
    hookBool('com.commonsware.cwac.netsecurity.conscrypt.CertPinManager', 'isChainValid', 'CWAC-Netsecurity CertPinManager');

    // -----------------------------------------------------------------------
    // 8. Apache / Legacy
    // -----------------------------------------------------------------------
    hookBool('org.apache.http.conn.ssl.SSLSocketFactory',               'isSecure',              'Apache SSLSocketFactory.isSecure');
    hookVoid('org.apache.http.conn.ssl.AbstractVerifier',               'verify',                'Apache AbstractVerifier');
    hookVoid('org.apache.harmony.xnet.provider.jsse.OpenSSLSocketImpl', 'verifyCertificateChain','Apache Harmony OpenSSLSocketImpl');
    hookVoid('ch.boye.httpclientandroidlib.conn.ssl.AbstractVerifier',  'verify',                'Boye AbstractVerifier');

    // -----------------------------------------------------------------------
    // 9. 3rd-party TrustManagers
    // -----------------------------------------------------------------------
    hookVoid('appcelerator.https.PinningTrustManager',                         'checkServerTrusted', 'Appcelerator PinningTrustManager');
    hookVoid('io.fabric.sdk.android.services.network.PinningTrustManager',     'checkServerTrusted', 'Fabric PinningTrustManager');
    hookVoid('io.netty.handler.ssl.util.FingerprintTrustManagerFactory',       'checkTrusted',       'Netty FingerprintTrustManagerFactory');

    // -----------------------------------------------------------------------
    // 10. WebView
    // -----------------------------------------------------------------------
    try {
        Java.use('android.webkit.WebViewClient').onReceivedSslError
            .implementation = function(view, handler) { handler.proceed(); };
        hooked++; ok('WebViewClient.onReceivedSslError');
    } catch(e) { skip('WebViewClient.onReceivedSslError'); }

    try {
        Java.use('android.webkit.WebViewClient').onReceivedError.overloads
            .forEach(function(ov) { ov.implementation = function() {}; });
        hooked++; ok('WebViewClient.onReceivedError');
    } catch(e) { skip('WebViewClient.onReceivedError'); }

    try {
        Java.use('org.apache.cordova.CordovaWebViewClient').onReceivedSslError
            .implementation = function(view, handler) { handler.proceed(); };
        hooked++; ok('Cordova WebViewClient.onReceivedSslError');
    } catch(e) { skip('Cordova WebViewClient.onReceivedSslError'); }

    // -----------------------------------------------------------------------
    // 11. Enterprise SDKs
    // -----------------------------------------------------------------------
    hookVoid('com.worklight.wlclient.api.WLClient', 'pinTrustedCertificatePublicKey', 'IBM MobileFirst pinTrustedCertificatePublicKey');

    try {
        Java.use('com.worklight.wlclient.certificatepinning.HostNameVerifierWithCertificatePinning')
            .verify.overloads.forEach(function(ov) {
                ov.implementation = function() {
                    if (ov.returnType.className === 'boolean') return true;
                };
            });
        hooked++; ok('WorkLight HostNameVerifier');
    } catch(e) { skip('WorkLight HostNameVerifier'); }

    hookBool('com.worklight.androidgap.plugin.WLCertificatePinningPlugin', 'execute', 'Worklight WLCertificatePinningPlugin');
    hookBool('nl.xservices.plugins.sslCertificateChecker',                 'execute', 'PhoneGap sslCertificateChecker');

    // -----------------------------------------------------------------------
    // 12. Chromium Cronet
    // -----------------------------------------------------------------------
    try {
        Java.use('org.chromium.net.impl.CronetEngineBuilderImpl')
            .enablePublicKeyPinningBypassForLocalTrustAnchors
            .implementation = function() {
                return this.enablePublicKeyPinningBypassForLocalTrustAnchors(true);
            };
        hooked++; ok('CronetEngineBuilderImpl.enablePublicKeyPinningBypass');
    } catch(e) { skip('CronetEngineBuilderImpl.enablePublicKeyPinningBypass'); }

    try {
        Java.use('org.chromium.net.CronetEngine$Builder')
            .enablePublicKeyPinningBypassForLocalTrustAnchors
            .implementation = function() {
                return this.enablePublicKeyPinningBypassForLocalTrustAnchors(true);
            };
        hooked++; ok('CronetEngine.Builder.enablePublicKeyPinningBypass');
    } catch(e) { skip('CronetEngine.Builder.enablePublicKeyPinningBypass'); }

    // -----------------------------------------------------------------------
    // 13. Flutter Java plugins
    // -----------------------------------------------------------------------
    hookBool('diefferson.http_certificate_pinning.HttpCertificatePinning', 'checkConnexion', 'Flutter HttpCertificatePinning');
    hookBool('com.macif.plugin.sslpinningplugin.SslPinningPlugin',        'checkConnexion', 'Flutter SslPinningPlugin');

    // -----------------------------------------------------------------------
    // 14. Appmattus Certificate Transparency
    // -----------------------------------------------------------------------
    try {
        Java.use('com.appmattus.certificatetransparency.internal.verifier.CertificateTransparencyBase')
            .verifyCertificateTransparency.overloads.forEach(function(ov) {
                ov.implementation = function() { return null; };
            });
        hooked++; ok('Appmattus CT Base');
    } catch(e) { skip('Appmattus CT Base'); }

    hookBool('com.appmattus.certificatetransparency.internal.verifier.CertificateTransparencyHostnameVerifier',
             'verify', 'Appmattus CT HostnameVerifier');
    hookTrust('com.appmattus.certificatetransparency.internal.verifier.CertificateTransparencyTrustManager',
              'checkServerTrusted', 'Appmattus CT TrustManager');

    // -----------------------------------------------------------------------
    // 15. SSLContext + HttpsURLConnection trust-all
    // -----------------------------------------------------------------------
    try {
        const X509TM  = Java.use('javax.net.ssl.X509TrustManager');
        const TAM     = Java.registerClass({
            name: 'com.frida.TrustAllManager',
            implements: [X509TM],
            methods: {
                checkClientTrusted: function() {},
                checkServerTrusted: function() {},
                getAcceptedIssuers: function() { return []; }
            }
        });

        const HNV = Java.use('javax.net.ssl.HostnameVerifier');
        const TAV = Java.registerClass({
            name: 'com.frida.TrustAllVerifier',
            implements: [HNV],
            methods: { verify: function() { return true; } }
        });

        const tamInst = TAM.$new();
        const tavInst = TAV.$new();

        let trustAllFactory = null;
        try {
            const SSLCtx = Java.use('javax.net.ssl.SSLContext');
            const ctx    = SSLCtx.getInstance('TLS');
            ctx.init(null, [tamInst], null);
            trustAllFactory = ctx.getSocketFactory();
            ok('Trust-all SSLSocketFactory created');
        } catch(e) { skip('Trust-all SSLSocketFactory'); }

        try {
            Java.use('javax.net.ssl.SSLContext')
                .init.overload('[Ljavax.net.ssl.KeyManager;', '[Ljavax.net.ssl.TrustManager;', 'java.security.SecureRandom')
                .implementation = function(km, tm, sr) { return this.init(km, [tamInst], sr); };
            hooked++; ok('SSLContext.init');
        } catch(e) { skip('SSLContext.init'); }

        try {
            const HTTPS = Java.use('javax.net.ssl.HttpsURLConnection');
            HTTPS.setDefaultHostnameVerifier.implementation  = function() { return this.setDefaultHostnameVerifier(tavInst); };
            HTTPS.setHostnameVerifier.implementation         = function() { return this.setHostnameVerifier(tavInst); };
            HTTPS.getDefaultHostnameVerifier.implementation  = function() { return Java.cast(tavInst, HNV); };
            hooked += 3;

            if (trustAllFactory) {
                HTTPS.setSSLSocketFactory.implementation        = function() { return this.setSSLSocketFactory(trustAllFactory); };
                HTTPS.setDefaultSSLSocketFactory.implementation = function() { return this.setDefaultSSLSocketFactory(trustAllFactory); };
                hooked += 2;
            }
            ok('HttpsURLConnection hooks');
        } catch(e) { skip('HttpsURLConnection: ' + e); }

    } catch(e) { skip('Trust-all TrustManager: ' + e); }

    console.log(C.cyan + '\n  Java hooks done: ' + hooked + ' active\n' + C.reset);
});

// ---------------------------------------------------------------------------
// 16. Flutter native (libflutter.so)
// ---------------------------------------------------------------------------
let flutterHooked = false;

function hookFlutterSSL() {
    const flutter = Process.findModuleByName('libflutter.so');
    if (!flutter) return false;

    const offsets = [0x5dc730, 0x5e5730, 0x5f1730, 0x673740];
    for (const off of offsets) {
        try {
            Interceptor.attach(flutter.base.add(off), {
                onLeave: function(ret) { ret.replace(0x1); }
            });
            hooked++; ok('Flutter SSL @ offset 0x' + off.toString(16));
            flutterHooked = true;
            return true;
        } catch(e) {}
    }

    const patterns = [
        '?? 0F 1C F8 ?? ?? 01 A9 ?? ?? 02 A9 ?? ?? 03 A9 ?? ?? ?? ?? 68 1A 40 F9',
        '?? 43 01 D1 FE 67 01 A9 F8 5F 02 A9 F6 57 03 A9 F4 4F 04 A9 13 00 40 F9 F4 03 00 AA 68 1A 40 F9',
        'FF 43 01 D1 FE 67 01 A9 ?? ?? 06 94 ?? ?? 06 94 68 1A 40 F9 15 15 41 F9 B5 00 00 B4 B6 4A 40 F9',
    ];
    for (const pat of patterns) {
        try {
            const res = Memory.scanSync(flutter.base, flutter.size, pat);
            if (res.length > 0) {
                Interceptor.attach(res[0].address, {
                    onLeave: function(ret) { ret.replace(0x1); }
                });
                hooked++; ok('Flutter SSL via pattern @ +0x' + res[0].address.sub(flutter.base).toString(16));
                flutterHooked = true;
                return true;
            }
        } catch(e) {}
    }

    skip('Flutter SSL — no offset matched (manual offset needed)');
    return false;
}

if (!hookFlutterSSL()) {
    try {
        const watch = (addr) => {
            if (!addr) return;
            Interceptor.attach(addr, {
                onEnter: function(args) { this.path = args[0].readCString(); },
                onLeave: function() {
                    if (this.path && this.path.includes('libflutter.so')) hookFlutterSSL();
                }
            });
        };
        watch(Module.findExportByName(null, 'dlopen'));
        watch(Module.findExportByName(null, 'android_dlopen_ext'));
    } catch(e) {}
}

// ---------------------------------------------------------------------------
// 17. Native OpenSSL / BoringSSL
// ---------------------------------------------------------------------------
for (const lib of ['libssl.so', 'libboringssl.so']) {
    try {
        if (Process.findModuleByName(lib)) {
            const fn = Module.findExportByName(lib, 'SSL_CTX_set_verify');
            if (fn) {
                Interceptor.attach(fn, {
                    onEnter: function(args) { args[1] = ptr(0); args[2] = ptr(0); }
                });
                hooked++; ok(lib + ' SSL_CTX_set_verify -> VERIFY_NONE');
            }
        }
    } catch(e) {}
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------
setTimeout(function() {
    console.log(C.cyan + '\n=== SSL bypass ready: ' + hooked + ' hook(s) active ===\n' + C.reset);
}, 1000);
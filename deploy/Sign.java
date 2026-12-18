import java.io.*;
import java.nio.file.*;
import java.security.*;
import java.util.*;
import java.util.jar.*;
import java.util.zip.ZipFile;
import jdk.security.jarsigner.JarSigner;

class Sign {
    public static void main(String[] args) throws Exception {
        var store = KeyStore.getInstance(new File("keystore"),
            System.getenv("ANDROID_KEYSTORE_PASSWORD").toCharArray());
        var key = (KeyStore.PrivateKeyEntry) store.getEntry(System.getenv("ANDROID_KEY_ALIAS"),
            new KeyStore.PasswordProtection(System.getenv("ANDROID_KEY_PASSWORD").toCharArray()));
        var signer = new JarSigner.Builder(key).signerName("HUB").build();
        try (var zip = new ZipFile("app.aab");
             var output = Files.newOutputStream(Path.of("signed.aab"))) {
            if (zip.stream().anyMatch(e -> e.getName().toUpperCase(Locale.ROOT)
                    .matches("META-INF/([^/]+[.](SF|RSA|DSA|EC)|SIG-[^/]+)")))
                throw new SecurityException();
            signer.sign(zip, output);
        }
        try (var jar = new JarFile("signed.aab", true)) {
            if (jar.getEntry("BundleConfig.pb") == null) throw new SecurityException();
            for (var entry : Collections.list(jar.entries())) {
                if (entry.isDirectory() || entry.getName().matches("META-INF/(MANIFEST.MF|HUB[.](SF|RSA|DSA|EC))"))
                    continue;
                try (var stream = jar.getInputStream(entry)) {
                    stream.transferTo(OutputStream.nullOutputStream());
                }
                if (entry.getCertificates() == null || !key.getCertificate().equals(entry.getCertificates()[0]))
                    throw new SecurityException();
            }
        }
    }
}

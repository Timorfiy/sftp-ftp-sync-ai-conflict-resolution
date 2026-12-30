package local.dbclient;

import java.io.*;
import java.net.InetAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.security.KeyStore;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.sql.*;
import java.util.Base64;
import org.eclipse.core.resources.ResourcesPlugin;
import org.eclipse.equinox.app.IApplicationContext;
import org.jkiss.dbeaver.headless.DBeaverHeadlessApplication;
import org.jkiss.dbeaver.headless.DBeaverTestPlatform;
import org.jkiss.dbeaver.model.DBPDataSourceContainer;
import org.jkiss.dbeaver.model.connection.*;
import org.jkiss.dbeaver.model.exec.DBCExecutionPurpose;
import org.jkiss.dbeaver.model.exec.jdbc.JDBCSession;
import org.jkiss.dbeaver.model.runtime.VoidProgressMonitor;
import org.jkiss.dbeaver.registry.DataSourceProviderRegistry;
import org.jkiss.dbeaver.registry.driver.DriverDescriptor;
import org.jkiss.dbeaver.runtime.DBWorkbench;

/** Separate Equinox test application. No network activity is requested on offline starts. */
public final class Probe extends DBeaverHeadlessApplication {
    private String phase = "boot";
    private static final String HOST = "mysql.test";
    private static final String DB = "synclab";
    private final VoidProgressMonitor monitor = new VoidProgressMonitor();

    private static void emit(String event) {
        System.out.println("LAB " + event);
        System.out.flush();
    }

    private static String state(Throwable error) {
        for (Throwable cause = error; cause != null; cause = cause.getCause()) {
            if (cause instanceof SQLException sql && sql.getSQLState() != null
                && sql.getSQLState().matches("[A-Z0-9]{5}")) return sql.getSQLState();
        }
        return "none";
    }

    @Override public Object start(IApplicationContext context) {
        boolean offline = !"tunnel".equals(System.getProperty("lab.mode"));
        try {
            super.start(context);
            phase = "platform";
            var platform = (DBeaverTestPlatform) DBWorkbench.getPlatform();
            try {
                var workspace = platform.getWorkspace();
                var project = workspace.getActiveProject();
                if (project == null) project = workspace.createProject("TunnelTest", null);
                var registry = project.getDataSourceRegistry();
                phase = "provider";
                var provider = DataSourceProviderRegistry.getInstance().getDataSourceProvider("mysql");
                var driver = (DriverDescriptor) provider.getDriver("mysql8");
                driver.getDriverLibraries().clear();
                driver.addDriverLibrary(Path.of(System.getProperty("lab.driver")).toString(), DBPDriverLibrary.FileType.jar);
                var conf = new DBPConnectionConfiguration();
                phase = "loopback";
                var ips = InetAddress.getAllByName(HOST);
                if (ips.length != 1 || !"127.0.0.1".equals(ips[0].getHostAddress())) throw new SecurityException();
                int port = Integer.parseInt(System.getProperty("lab.port", "0"));
                if ((!offline && port < 1024) || port > 65535) throw new SecurityException();
                conf.setHostName(HOST);
                conf.setHostPort(Integer.toString(port));
                conf.setDatabaseName(DB);
                conf.setUrl("jdbc:mysql://" + HOST + ":" + port + "/" + DB);
                conf.setUserName("reader");
                conf.setProperty("sslMode", "VERIFY_IDENTITY");
                conf.setProperty("useSSL", "true");
                conf.setProperty("requireSSL", "true");
                conf.setProperty("verifyServerCertificate", "true");
                conf.setProperty("autoReconnect", "false");
                conf.setProperty("allowLoadLocalInfile", "false");
                conf.setProperty("allowUrlInLocalInfile", "false");
                conf.setProperty("allowMultiQueries", "false");
                conf.setProperty("allowPublicKeyRetrieval", "false");
                conf.setProperty("connectTimeout", "7000");
                conf.setProperty("socketTimeout", "45000");
                phase = "descriptor";
                DBPDataSourceContainer ds = registry.createDataSource(driver, conf);
                ds.setTemporary(true);
                ds.setSavePassword(false);
                try {
                    phase = "driver";
                    driver.validateFilesPresence(monitor, ds);
                    Driver instance = driver.getDriverLoader(ds).getDriverInstance(monitor);
                    if (!instance.getClass().getName().equals("com.mysql.cj.jdbc.Driver")
                        || !instance.acceptsURL(conf.getUrl())) throw new SecurityException();
                    String providerName = driver.getDataSourceProvider().getClass().getSimpleName();
                    if (!"MySQLDataSourceProvider".equals(providerName)) throw new SecurityException();
                    emit("ready " + platform.getClass().getSimpleName() + " " + providerName + " " + driver.getId()
                        + " " + instance.getMajorVersion() + "." + instance.getMinorVersion());
                    var input = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
                    if (!offline) {
                        phase = "trust";
                        installTrust(ds.getConnectionConfiguration(), input.readLine());
                    }
                    phase = "auth";
                    String password = input.readLine();
                    if (password == null || password.isBlank()) throw new SecurityException();
                    ds.getConnectionConfiguration().setUserPassword(password);
                    if (!offline) {
                        phase = "connect";
                        if (!ds.connect(monitor, true, false)) throw new SQLException();
                        exercise(ds, input);
                    }
                } finally {
                    ds.getConnectionConfiguration().setUserPassword(null);
                    if (ds.isConnected()) ds.disconnect(monitor);
                    ds.dispose();
                }
            } finally {
                platform.dispose();
                ResourcesPlugin.getWorkspace().save(true, null);
            }
            emit("done");
            return EXIT_OK;
        } catch (Throwable failure) {
            if (offline) failure.printStackTrace();
            emit("fail " + phase + " " + failure.getClass().getSimpleName() + " " + state(failure));
            return 2;
        }
    }

    private static void installTrust(DBPConnectionConfiguration conf, String pem) throws Exception {
        var ca = (X509Certificate) CertificateFactory.getInstance("X.509").generateCertificate(
            new ByteArrayInputStream(Base64.getDecoder().decode(pem)));
        ca.checkValidity();
        if (ca.getBasicConstraints() < 0) throw new SecurityException();
        var store = KeyStore.getInstance("PKCS12");
        store.load(null, null);
        store.setCertificateEntry("netlab", ca);
        var path = Path.of(System.getProperty("java.io.tmpdir"), "public-ca.p12");
        try (var out = Files.newOutputStream(path, StandardOpenOption.CREATE_NEW)) { store.store(out, new char[0]); }
        conf.setProperty("trustCertificateKeyStoreUrl", path.toUri().toString());
        conf.setProperty("trustCertificateKeyStoreType", "PKCS12");
        conf.setProperty("trustCertificateKeyStorePassword", "");
        conf.setProperty("fallbackToSystemTrustStore", "false");
    }

    private void exercise(DBPDataSourceContainer ds, BufferedReader input) throws Exception {
        phase = "session";
        var source = ds.getDataSource();
        if (!source.getClass().getName().startsWith("org.jkiss.dbeaver.ext.mysql.")) throw new SecurityException();
        var context = source.getDefaultInstance().getDefaultContext(monitor, false);
        try (var session = (JDBCSession) context.openSession(monitor, DBCExecutionPurpose.USER, "Tunnel test")) {
            try (var statement = session.createStatement();
                 var row = statement.executeQuery("SHOW SESSION STATUS LIKE 'Ssl_cipher'")) {
                if (!row.next() || !row.getString(2).matches("[a-zA-Z0-9_-]+")) throw new SecurityException();
                emit("session " + source.getClass().getSimpleName() + " " + session.getClass().getSimpleName()
                    + " " + row.getString(2));
            }
            phase = "select";
            long first = select(session);
            for (String action; (action = input.readLine()) != null; ) {
                switch (action) {
                    case "select" -> {
                        if (select(session) != first) throw new SecurityException();
                    }
                    case "sleep", "closed" -> {
                        phase = "interrupt";
                        try (var statement = session.createStatement()) {
                            if (action.equals("sleep")) emit("starting " + first);
                            try (var row = statement.executeQuery(action.equals("sleep")
                                ? "SELECT SLEEP(30)" : "SELECT 42")) {
                                if (row.next()) throw new IllegalStateException();
                            }
                            throw new IllegalStateException();
                        } catch (SQLException ex) {
                            String sqlState = state(ex);
                            if (!sqlState.startsWith("08")) throw ex;
                            emit("closed " + first + " " + sqlState);
                            return;
                        }
                    }
                    case "quit" -> { return; }
                    default -> throw new SecurityException();
                }
            }
        }
    }

    private static long select(JDBCSession session) throws SQLException {
        try (var statement = session.createStatement();
             var row = statement.executeQuery("SELECT CONNECTION_ID(), 6 * 7, DATABASE()")) {
            if (!row.next() || row.getInt(2) != 42 || !DB.equals(row.getString(3))) throw new SecurityException();
            long id = row.getLong(1);
            emit("select " + id + " 42");
            return id;
        }
    }
}

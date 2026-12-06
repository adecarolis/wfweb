// Unit test for the Shared Station access control (include/access.h):
// password hashing, accounts and their files, the first-run setup code,
// login lockout, browser sessions and API tokens, the audit log.  Built and
// run by tests/test_cpp_units.py; a low iteration count keeps it quick.
#include "access.h"

#include <QCryptographicHash>
#include <QDebug>
#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QJsonArray>
#include <QJsonDocument>
#include <QPasswordDigestor>
#include <QTemporaryDir>
#include <cstdlib>

namespace {
void require(bool condition, const char *message)
{
    if (!condition) { qCritical() << "FAIL:" << message; ::exit(1); }
}

const int kIters = 2000;

QString readAll(const QString &path)
{
    QFile f(path);
    if (!f.open(QIODevice::ReadOnly)) return QString();
    return QString::fromUtf8(f.readAll());
}

// Login as the three-step dance the server performs.
AccessControl::LoginResult login(AccessControl &ac, const QString &name, const QString &password,
                                 const QString &ip, QByteArray *token = nullptr, int *retry = nullptr)
{
    const AccessControl::LoginCheck check = ac.loginPrecheck(name, ip);
    if (check.locked) {
        if (retry) *retry = check.retryAfterSecs;
        return AccessControl::LoginResult::Locked;
    }
    const bool ok = AccessControl::verifyPassword(password, check.hash);
    return ac.loginFinish(name, ok, ip, "test-agent", token, retry);
}
} // namespace

int main()
{
    // --- roles ---
    require(Access::roleFromName("Admin") == Access::Role::Admin, "role names are case-insensitive");
    require(Access::roleFromName("root") == Access::Role::None, "unknown role is None");
    require(Access::Role::Operate > Access::Role::Control && Access::Role::Control > Access::Role::Listen,
            "roles are ordered");
    require(Access::roleName(Access::roleFromName("operate")) == "operate", "role name round trip");

    // --- capabilities ---
    using Access::Cap;
    require(Access::roleAllows(Access::Role::Listen, Cap::View) && !Access::roleAllows(Access::Role::Listen, Cap::Control),
            "a listener watches, does not tune");
    require(Access::roleAllows(Access::Role::Control, Cap::Control) && !Access::roleAllows(Access::Role::Control, Cap::Tx),
            "control tunes, does not transmit");
    require(Access::roleAllows(Access::Role::Operate, Cap::Tx) && !Access::roleAllows(Access::Role::Operate, Cap::Admin),
            "operate transmits, does not administer");
    require(Access::roleAllows(Access::Role::Admin, Cap::Admin), "admin does everything");
    require(!Access::roleAllows(Access::Role::None, Cap::View), "no role, nothing");
    require(Access::commandCapability("getStatus") == Cap::View, "getStatus is view");
    require(Access::commandCapability("enableAudio") == Cap::View, "a listener may hear");
    require(Access::commandCapability("setFrequency") == Cap::Control, "setFrequency is control");
    require(Access::commandCapability("setToneFreq") == Cap::Control && Access::commandCapability("setTsqlFreq") == Cap::Control,
            "both tones are control");
    require(Access::commandCapability("setPTT") == Cap::Tx, "setPTT is tx");
    require(Access::commandCapability("setTuner") == Cap::Tx, "the antenna tuner transmits");
    require(Access::commandCapability("enableMic") == Cap::Tx, "the mic is tx");
    require(Access::commandCapability("qsoLogged") == Cap::Tx, "logging goes with operating");
    require(Access::commandCapability("setStationCallsign") == Cap::Admin, "the station callsign is admin");
    require(Access::commandCapability("setPower") == Cap::Admin, "rig power is admin");
    require(Access::commandCapability("someNewCommand") == Cap::Admin, "an unknown command fails closed");
    require(Access::restCapability("GET", "/api/v1/radio/ptt") == Cap::View, "every GET is view");
    // A shared station does not take writes to the radio over REST at all.
    require(Access::restReadOnly("PUT", "/api/v1/radio/ptt") && Access::restReadOnly("POST", "/api/v1/radio/cw")
            && Access::restReadOnly("DELETE", "/api/v1/radio/cw") && Access::restReadOnly("PUT", "/api/v1/radio/frequency")
            && Access::restReadOnly("put", "/api/v1/radio/tx") && Access::restReadOnly("POST", "/api/v1/radio/memories/3/recall")
            && Access::restReadOnly("POST", "/api/v1/radio/memories"), "every write under /radio is refused");
    require(!Access::restReadOnly("GET", "/api/v1/radio/ptt") && !Access::restReadOnly("GET", "/api/v1/radio/memories")
            && !Access::restReadOnly("OPTIONS", "/api/v1/radio/frequency"), "reading the radio is not");
    require(!Access::restReadOnly("POST", "/api/v1/logbook") && !Access::restReadOnly("POST", "/api/v1/sstv/images")
            && !Access::restReadOnly("PUT", "/api/v1/station") && !Access::restReadOnly("PUT", "/api/v1/shared/policy")
            && !Access::restReadOnly("PUT", "/api/v1/radiology"), "nor is what is not the radio");
    require(Access::restCapability("PUT", "/api/v1/radio/frequency") == Cap::Admin, "the table has no row for it: fails closed");
    {
        require(Access::txInhibitExempt("qsoLogged") && Access::txInhibitExempt("updateQso") && Access::txInhibitExempt("deleteQso")
                && Access::txInhibitExempt("stopCW"), "TX inhibit spares the log and STOP");
        require(!Access::txInhibitExempt("sendCW") && !Access::txInhibitExempt("setTuner") && !Access::txInhibitExempt("packetTx")
                && !Access::txInhibitExempt("enableMic") && !Access::txInhibitExempt("someNewCommand"), "and nothing that transmits");
    }
    require(Access::restCapability("POST", "/api/v1/logbook") == Cap::Tx, "logbook write is operate");
    require(Access::restCapability("PUT", "/api/v1/logbook/abc") == Cap::Tx && Access::restCapability("DELETE", "/api/v1/logbook/abc") == Cap::Tx
            && Access::restCapability("POST", "/api/v1/logbook/exported") == Cap::Tx, "one's own QSOs are operate");
    require(Access::restCapability("DELETE", "/api/v1/logbook") == Cap::Admin && Access::restCapability("POST", "/api/v1/logbook/adif") == Cap::Admin
            && Access::restCapability("GET", "/api/v1/logbook/adif") == Cap::View, "clearing and importing the whole log is admin");
    // A trailing slash is the same route: read as "a QSO of the log" it let
    // an operate account clear the whole of it (2026-11-21).
    require(Access::restCapability("DELETE", "/api/v1/logbook/") == Cap::Admin && Access::restCapability("DELETE", "/api/v1/logbook//") == Cap::Admin
            && Access::restCapability("POST", "/api/v1/logbook/adif/") == Cap::Admin
            && Access::restCapability("PUT", "/api/v1/station/") == Cap::Admin, "a trailing slash does not lower a route");
    require(Access::restReadOnly("PUT", "/api/v1/radio/") && Access::restReadOnly("PUT", "/api/v1/radio/frequency/"), "nor open the radio");
    require(Access::commandCapability("mergeLogbook") == Cap::Admin, "the browser-log migration is admin");
    require(Access::commandCapability("updateQso") == Cap::Tx && Access::seatExempt("updateQso") && Access::seatExempt("deleteQso")
            && !Access::seatExempt("qsoLogged"), "correcting the log needs no seat, logging does");
    require(Access::restCapability("PUT", "/api/v1/station") == Cap::Admin, "station identity is admin");
    require(Access::commandCapability("setContestKeyer") == Cap::Tx && !Access::seatExempt("setContestKeyer")
            && Access::txInhibitExempt("setContestKeyer"), "the contest keyer's set is the operator's, with the seat, TX inhibit or not");
    require(Access::commandCapability("clientLog") == Cap::Control && Access::seatExempt("clientLog"), "a page's breadcrumb needs no seat");
    require(Access::restCapability("PUT", "/api/v1/contest/keyer") == Cap::Tx && Access::restCapability("PUT", "/api/v1/contest/clips/f1.wav") == Cap::Tx
            && Access::restCapability("DELETE", "/api/v1/contest/clips/f1.wav") == Cap::Tx
            && Access::restCapability("GET", "/api/v1/contest/clips/f1.wav") == Cap::View
            && Access::restCapability("PUT", "/api/v1/contest/other") == Cap::Admin, "contest keyer over REST is operate");
    require(Access::restCapability("PUT", "/api/v1/contest/active") == Cap::Tx && Access::restCapability("PUT", "/api/v1/contest/active/") == Cap::Tx
            && Access::restCapability("GET", "/api/v1/contest/sessions") == Cap::View
            && Access::restCapability("POST", "/api/v1/contest/sessions") == Cap::Admin
            && Access::restCapability("PUT", "/api/v1/contest/sessions/abcdef123456") == Cap::Admin
            && Access::restCapability("DELETE", "/api/v1/contest/sessions/abcdef123456") == Cap::Admin
            && Access::restCapability("POST", "/api/v1/contest/sessions/abcdef123456/merge") == Cap::Admin,
            "a contest session is the admin's, which one is worked the operator's");
    require(Access::auditKind("contest-open") == "log" && Access::auditKind("contest-merge") == "log", "contest events are log events");
    require(Access::restCapability("POST", "/api/v1/new/thing") == Cap::Admin, "unknown write fails closed");
    {
        const QStringList denied = Access::commandsDeniedTo(Access::Role::Listen);
        require(denied.contains("setFrequency") && denied.contains("setPTT") && !denied.contains("getStatus"),
                "denied list for a listener");
        require(Access::commandsDeniedTo(Access::Role::Admin).isEmpty(), "nothing denied to an admin");
        require(!Access::commandsDeniedTo(Access::Role::Operate).contains("setPTT") &&
                Access::commandsDeniedTo(Access::Role::Operate).contains("setPower"), "denied list for an operator");
    }
    require(Access::commandCapability("seatTake") == Cap::Control, "asking for the seat is control");
    require(Access::commandCapability("seatClear") == Cap::Admin, "clearing the seat is admin");
    require(Access::seatExempt("seatTake") && Access::seatExempt("setDigiActive") && !Access::seatExempt("setFrequency"),
            "seat exemptions");
    {
        const QStringList needs = Access::commandsNeedingSeat();
        require(needs.contains("setFrequency") && needs.contains("setPTT") && needs.contains("enableMic"),
                "tuning and keying need the seat");
        require(!needs.contains("getStatus") && !needs.contains("setDigiActive") && !needs.contains("setPower"),
                "watching, decoding and administering do not");
    }

    // --- password hashing ---
    const QString hash = AccessControl::hashPassword("correct horse battery staple", kIters);
    require(hash.startsWith("pbkdf2-sha256$2000$"), "hash names the algorithm and the iterations");
    require(AccessControl::verifyPassword("correct horse battery staple", hash), "right password verifies");
    require(!AccessControl::verifyPassword("Correct horse battery staple", hash), "wrong password fails");
    require(!AccessControl::verifyPassword("x", "garbage"), "malformed hash fails closed");
    require(!AccessControl::verifyPassword("x", "pbkdf2-sha256$0$AA==$AA=="), "zero iterations fails closed");
    require(AccessControl::hashPassword("same", kIters) != AccessControl::hashPassword("same", kIters),
            "every hash gets its own salt");
    {
        // Whatever implementation derived the key (libcrypto when found, Qt
        // otherwise), the hash must verify against Qt's PBKDF2: they are
        // interchangeable across machines.
        const QStringList parts = hash.split('$');
        const QByteArray salt = QByteArray::fromBase64(parts[2].toLatin1());
        const QByteArray key = QByteArray::fromBase64(parts[3].toLatin1());
        const QByteArray qt = QPasswordDigestor::deriveKeyPbkdf2(QCryptographicHash::Sha256,
                                                                  QByteArray("correct horse battery staple"),
                                                                  salt, kIters, key.size());
        require(qt == key, "native and Qt PBKDF2 agree");
    }
    QString err;
    require(!AccessControl::validPassword("short", &err) && !err.isEmpty(), "short password refused");
    require(AccessControl::validPassword("long enough", nullptr), "8+ characters accepted");
    require(!AccessControl::validName("a", nullptr), "one-letter name refused");
    require(!AccessControl::validName("has space", nullptr), "space in name refused");
    require(AccessControl::validName("k1fm.club-2", nullptr), "dots, dashes, digits accepted");
    require(!AccessControl::nameAllowed("rigctld") && !AccessControl::nameAllowed("Anonymous") && !AccessControl::nameAllowed("a b"),
            "the audit log's own names are nobody's account");
    require(AccessControl::nameAllowed("rigctld2") && AccessControl::validName("rigctld"), "only for a new account, a name like them is fine");

    // --- HTTP helpers ---
    require(AccessControl::cookieValue("theme=dark; wfweb_session=abc.def-ghi; other=1", "wfweb_session") == "abc.def-ghi",
            "cookie value found among others");
    require(AccessControl::cookieValue("xwfweb_session=no; wfweb_session2=no", "wfweb_session").isEmpty(),
            "cookie name must match exactly");
    require(AccessControl::bearerToken("Bearer  tok123 ") == "tok123", "bearer token trimmed");
    require(AccessControl::bearerToken("bearer tok") == "tok", "bearer scheme is case-insensitive");
    require(AccessControl::bearerToken("Basic dXNlcg==").isEmpty(), "other schemes ignored");
    require(AccessControl::randomToken().size() == 43 && AccessControl::randomToken() != AccessControl::randomToken(),
            "tokens are 32 random bytes, base64url");
    require(AccessControl::tokenHash("a").size() == 64, "token hash is SHA-256 hex");

    // --- the client address behind a proxy (X-Forwarded-For) ---
    {
        using Subnets = QList<QPair<QHostAddress, int>>;
        const Subnets lo{QHostAddress::parseSubnet("127.0.0.1/32")};
        const Subnets lan{QHostAddress::parseSubnet("127.0.0.1/32"), QHostAddress::parseSubnet("10.0.0.0/8")};
        const QHostAddress peer("127.0.0.1"), other("192.0.2.5");
        require(AccessControl::forwardedClient(other, "203.0.113.9", lo) == other, "untrusted peer: header ignored");
        require(AccessControl::forwardedClient(peer, "", lo) == peer, "trusted peer, no header: the peer");
        require(AccessControl::forwardedClient(peer, "203.0.113.9", lo) == QHostAddress("203.0.113.9"), "one address");
        require(AccessControl::forwardedClient(peer, "1.2.3.4, 203.0.113.9", lo) == QHostAddress("203.0.113.9"),
                "Cloudflare / nginx append: the rightmost address, not the client's own first entry");
        require(AccessControl::forwardedClient(peer, "203.0.113.9, 10.0.0.2", lan) == QHostAddress("203.0.113.9"),
                "an inner proxy's own address is skipped");
        require(AccessControl::forwardedClient(peer, "10.0.0.7, 10.0.0.2", lan) == QHostAddress("10.0.0.7"),
                "every entry trusted: the leftmost");
        require(AccessControl::forwardedClient(peer, "unknown, 203.0.113.9:4711", lo) == QHostAddress("203.0.113.9"),
                "garbage skipped, port stripped");
        require(AccessControl::forwardedClient(peer, "[2001:db8::1]:443", lo) == QHostAddress("2001:db8::1"),
                "bracketed IPv6 with a port");
        require(AccessControl::forwardedClient(QHostAddress("::ffff:127.0.0.1"), "203.0.113.9", lo)
                        == QHostAddress("203.0.113.9"), "IPv4-mapped peer matches the v4 block");
        require(AccessControl::forwardedClient(peer, "nonsense", lo) == peer, "nothing usable: the peer");
        // What a proxy of ours wrote when it did not know its client: the
        // entry to its left is the client's own word and is not believed.
        require(AccessControl::forwardedClient(peer, "6.6.6.6, unknown", lo) == peer
                && AccessControl::forwardedClient(peer, "6.6.6.6, unix:", lo) == peer, "an unparseable last hop: nothing left of it is believed");
        require(AccessControl::forwardedClient(peer, "6.6.6.6, unknown, 10.0.0.2", lan) == QHostAddress("10.0.0.2"),
                "... the furthest proxy known is the best there is");
        require(!AccessControl::forwardedClient(peer, "fe80::1%x login admin@10.0.0.1 admin", lo).toString().contains(' '),
                "an IPv6 zone id carries no text into the log");
    }

    // --- public addresses (the console page's internet warning) ---
    {
        for (const char *a : {"127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.254", "192.168.1.20",
                              "100.64.0.1", "100.101.102.103", "169.254.10.1", "0.0.0.0", "224.0.0.251",
                              "255.255.255.255", "::1", "::", "fe80::1", "fd7a:115c:a1e0::1", "fc00::5",
                              "ff02::1", "::ffff:192.168.1.20", "::ffff:127.0.0.1"})
            require(!AccessControl::publicAddress(QHostAddress(QLatin1String(a))), qPrintable(QString("not public: ") + a));
        for (const char *a : {"8.8.8.8", "203.0.113.9", "172.32.0.1", "100.128.0.1", "1.1.1.1",
                              "2001:4860:4860::8888", "2a01:e0a::1", "::ffff:8.8.8.8"})
            require(AccessControl::publicAddress(QHostAddress(QLatin1String(a))), qPrintable(QString("public: ") + a));
        require(!AccessControl::publicAddress(QHostAddress()), "no address is not public");
    }

    QTemporaryDir tmp;
    require(tmp.isValid(), "temporary directory");
    const QString dir = tmp.filePath("shared");

    // --- first run: no users, a setup code, the first admin ---
    {
        AccessControl ac(dir);
        ac.setIterations(kIters);
        require(ac.load(&err), qPrintable("load creates the directory: " + err));
        require(QFileInfo(dir).isDir(), "directory created");
        require(ac.userCount() == 0 && !ac.hasAdmin(), "starts empty");
        const QString code = ac.setupCode();
        require(code.size() == 9 && code[4] == '-', "setup code is XXXX-XXXX");
        require(ac.setupCodeMatches(code.toLower()) && ac.setupCodeMatches(code.mid(0, 4) + code.mid(5)),
                "setup code matches without case or dash");
        require(!ac.setupCodeMatches("AAAA-AAAA") || code == "AAAA-AAAA", "wrong setup code refused");

        const QString adminId = ac.setupAdmin("alain", AccessControl::hashPassword("hunter2hunter2", kIters), "k1fm", "10.0.0.1", &err);
        require(!adminId.isEmpty(), qPrintable("admin created: " + err));
        require(ac.hasAdmin() && ac.setupCode().isEmpty(), "setup code gone once an admin exists");
        require(!ac.setupRequired(), "setup no longer required");
        require(ac.setupAdmin("second", "h", "", "10.0.0.1", &err).isEmpty(), "no second setup");
        require(ac.user(adminId).callsign == "K1FM", "callsign normalized upper-case");
        require(ac.user(adminId).role == Access::Role::Admin, "first user is admin");

        require(ac.addUser("alain", "h", Access::Role::Listen, "", &err).isEmpty() && err.contains("taken"),
                "duplicate name refused");
        require(ac.addUser("ALAIN", "h", Access::Role::Listen, "", &err).isEmpty(), "duplicate ignoring case refused");
        const QString opId = ac.addUser("op", AccessControl::hashPassword("operator-pw", kIters), Access::Role::Operate, "w1aw", &err);
        require(!opId.isEmpty(), "operator added");
        require(ac.userCount() == 2, "two users");

        // Phase 6: what the station identifies as while the account has the seat.
        require(!ac.user(opId).onAirOwn && ac.user(opId).toJson(false)["onAir"].toString() == "station",
                "onAir defaults to the station call");
        require(ac.setCallsign(opId, "") && !ac.setOnAir(opId, "own", &err) && err.contains("callsign"),
                "own is refused without a callsign");
        require(ac.setCallsign(opId, "w1aw"), "callsign back");
        require(!ac.setOnAir(opId, "mine", &err) && err.contains("station or own"), "onAir: only station or own");
        require(!ac.setOnAir("nobody", "own", &err), "onAir: unknown account");
        require(ac.setOnAir(opId, "own", &err) && ac.user(opId).onAirOwn, "own is accepted with a callsign");
        require(ac.user(opId).toJson(false)["onAir"].toString() == "own", "onAir in the API shape");
        require(AccessControl::validCallsign("F/K1FM") && AccessControl::validCallsign("w1abc/p") && AccessControl::validCallsign(""),
                "callsigns: prefix, suffix, none");
        require(!AccessControl::validCallsign("K1 FM") && !AccessControl::validCallsign("K1FM-7") && !AccessControl::validCallsign("/K1FM")
                && !AccessControl::validCallsign("ABC") && !AccessControl::validCallsign("123"), "callsigns: junk refused");
        require(AccessControl::normalizeCallsign(" f/k1fm ") == "F/K1FM", "the callsign keeps its slash");

        // Notes: the admins' free text about an account, kept in users.json.
        require(ac.user(opId).notes.isEmpty() && ac.user(opId).toJson(false)["notes"].toString().isEmpty(), "no notes to begin with");
        require(ac.setNotes(opId, "  Discord 1234567890\n member #42\t "), "notes are set");
        require(ac.user(opId).notes == "Discord 1234567890 member #42", "notes: trimmed, control characters out");
        require(ac.setNotes(opId, QString(2000, 'x')) && ac.user(opId).notes.size() == AccessControl::kMaxNotes, "notes are capped");
        require(!ac.setNotes("nobody", "x"), "notes: unknown account");
        require(ac.setNotes(opId, "member #42"), "notes back");
        {
            AccessControl again(dir);
            again.load();
            require(again.user(opId).notes == "member #42", "notes survive a reload");
        }

        // Export / import: the list travels with its hashes, without ids,
        // sessions or tokens; an import adds and never replaces.
        {
            const QJsonObject file = ac.exportUsers();
            const QJsonArray list = file["users"].toArray();
            require(file["wfwebUsers"].toInt() == 1 && list.size() == ac.userCount(), "export lists every account");
            QJsonObject opEntry;
            for (const QJsonValue &v : list)
                if (v.toObject()["username"].toString() == ac.user(opId).name) opEntry = v.toObject();
            require(opEntry["passwordHash"].toString() == ac.user(opId).passwordHash && opEntry["notes"].toString() == "member #42",
                    "export carries the hash and the notes");
            require(!opEntry.contains("id") && !opEntry.contains("tokens"), "export has no ids and no tokens");

            const QString dir2 = dir + "-import";
            AccessControl other(dir2);
            other.load();
            QString err;
            for (const QJsonValue &v : list)
                require(!other.importUser(v.toObject(), v.toObject()["passwordHash"].toString(), &err).isEmpty(), "import: every exported account");
            require(other.userCount() == ac.userCount(), "import: same number of accounts");
            bool f = false;
            const AccessUser moved = other.userByName(ac.user(opId).name, &f);
            require(f && moved.id != opId && moved.role == ac.user(opId).role && moved.notes == "member #42"
                    && moved.callsign == ac.user(opId).callsign && moved.onAirOwn == ac.user(opId).onAirOwn, "import keeps the account's fields");
            require(moved.passwordHash == ac.user(opId).passwordHash, "import keeps the password");
            require(other.importUser(opEntry, opEntry["passwordHash"].toString(), &err).isEmpty() && err.contains("taken"), "import never replaces an account");
            QJsonObject bad = opEntry;
            bad["username"] = "someone";
            require(other.importUser(bad, "not-a-hash", &err).isEmpty() && err == "no password", "import: a hash it cannot read");
            const QString goodSalt = QString::fromLatin1(QByteArray(16, 's').toBase64());
            const QString goodKey = QString::fromLatin1(QByteArray(32, 'k').toBase64());
            require(!AccessControl::validPasswordHash("") && !AccessControl::validPasswordHash("pbkdf2-sha256$0$" + goodSalt + "$" + goodKey)
                    && AccessControl::validPasswordHash("pbkdf2-sha256$1000$" + goodSalt + "$" + goodKey)
                    && AccessControl::validPasswordHash(AccessControl::hashPassword("some password", kIters)), "hash shapes");
            // A one-byte key lets one password in a few hundred through; a
            // hundred million rounds is a login that never ends.
            require(!AccessControl::validPasswordHash("pbkdf2-sha256$1000$YQ==$YQ==")
                    && !AccessControl::validPasswordHash("pbkdf2-sha256$1000$" + goodSalt + "$YQ==")
                    && !AccessControl::validPasswordHash("pbkdf2-sha256$100000000$" + goodSalt + "$" + goodKey)
                    && !AccessControl::validPasswordHash("pbkdf2-sha256$999$" + goodSalt + "$" + goodKey), "hash bounds: key, salt and rounds");
            bad["role"] = "owner";
            require(other.importUser(bad, opEntry["passwordHash"].toString(), &err).isEmpty() && err.startsWith("role"), "import: unknown role");
            bad["role"] = "listen"; bad["callsign"] = "K1 FM";
            require(other.importUser(bad, opEntry["passwordHash"].toString(), &err).isEmpty() && err.startsWith("callsign"), "import: bad callsign");
            bad["callsign"] = ""; bad["onAir"] = "own"; bad["disabled"] = true;
            const QString sid = other.importUser(bad, opEntry["passwordHash"].toString(), &err);
            require(!sid.isEmpty() && !other.user(sid).onAirOwn && other.user(sid).disabled, "import: own needs a callsign, disabled is kept");
            QDir(dir2).removeRecursively();
        }

        // Files: owner-only, no password or token in the API shape.
        const QFile::Permissions perms = QFileInfo(dir + "/users.json").permissions();
        require(QFile::exists(dir + "/users.json"), "users.json written");
        require(!(perms & (QFileDevice::ReadGroup | QFileDevice::ReadOther)), "users.json is owner-only");
        require(readAll(dir + "/users.json").contains("pbkdf2-sha256$"), "hash is on disk");
        require(!QJsonDocument(ac.user(adminId).toJson(false)).toJson().contains("pbkdf2"), "API shape has no hash");
    }

    // --- reload from disk ---
    {
        AccessControl ac(dir);
        ac.setIterations(kIters);
        require(ac.load(&err), "reload");
        require(ac.userCount() == 2 && ac.hasAdmin(), "users survive a reload");
        bool found = false;
        const AccessUser op = ac.userByName("OP", &found);
        require(found && op.role == Access::Role::Operate && op.callsign == "W1AW", "user found by name, any case");
        require(op.onAirOwn, "onAir survives a reload");
        require(ac.setOnAir(op.id, "station") && !ac.user(op.id).onAirOwn, "onAir back to the station call");
        require(ac.setOnAir(op.id, "own"), "and own again");

        // --- login ---
        QByteArray token;
        require(login(ac, "op", "operator-pw", "10.0.0.2", &token) == AccessControl::LoginResult::Ok, "login ok");
        require(token.size() == 43, "login mints a cookie token");
        require(login(ac, "op", "wrong", "10.0.0.2") == AccessControl::LoginResult::BadCredentials, "wrong password");
        require(login(ac, "nobody", "whatever", "10.0.0.2") == AccessControl::LoginResult::BadCredentials, "unknown user");
        require(!ac.loginPrecheck("nobody", "10.0.0.2").hash.isEmpty(), "unknown user still gets a hash to verify (decoy)");

        AccessPrincipal p = ac.resolveSession(token);
        require(p.authenticated && p.name == "op" && p.role == Access::Role::Operate && p.via == "session",
                "session resolves to its user");
        require(!ac.resolveSession("not-a-token").authenticated, "unknown token is anonymous");
        require(!ac.resolveSession(QByteArray()).authenticated, "empty token is anonymous");
        require(QFile::exists(dir + "/sessions.json"), "sessions persisted");
        require(!readAll(dir + "/sessions.json").contains(token), "sessions.json holds the hash, never the token");

        // Sessions survive a restart.
        {
            AccessControl ac2(dir);
            ac2.setIterations(kIters);
            require(ac2.load(&err), "reload 2");
            require(ac2.resolveSession(token).authenticated, "session survives a restart");
        }

        // Disabling the account ends its sessions and refuses the login.
        require(ac.setDisabled(op.id, true), "disable");
        require(!ac.resolveSession(token).authenticated, "disabled user's session is gone");
        require(login(ac, "op", "operator-pw", "10.0.0.2") == AccessControl::LoginResult::Disabled, "disabled login");
        require(ac.setDisabled(op.id, false), "re-enable");

        // Logout.
        require(login(ac, "op", "operator-pw", "10.0.0.2", &token) == AccessControl::LoginResult::Ok, "login again");
        ac.logout(token);
        require(!ac.resolveSession(token).authenticated, "logged-out token is dead");

        // Idle expiry, with a controllable clock.
        QDateTime fake = QDateTime::currentDateTimeUtc();
        ac.setClock([&fake] { return fake; });
        require(login(ac, "op", "operator-pw", "10.0.0.2", &token) == AccessControl::LoginResult::Ok, "login 3");
        fake = fake.addDays(AccessControl::kSessionIdleDays - 1);
        require(ac.resolveSession(token).authenticated, "session alive a day before expiry");
        fake = fake.addDays(AccessControl::kSessionIdleDays);   // no touch since: now idle too long
        ac.expireSessions();
        require(!ac.resolveSession(token).authenticated, "idle session expired");

        // --- lockout: five misses lock the name and the address ---
        fake = QDateTime::currentDateTimeUtc();
        int retry = 0;
        for (int i = 0; i < AccessControl::kLockoutFailures - 1; i++)
            require(login(ac, "op", "wrong", "10.0.0.3") == AccessControl::LoginResult::BadCredentials, "miss counted");
        require(login(ac, "op", "wrong", "10.0.0.3", nullptr, &retry) == AccessControl::LoginResult::Locked, "fifth miss locks");
        require(retry > 0 && retry <= AccessControl::kLockoutBaseSecs, "retry-after is the base lock");
        require(login(ac, "op", "operator-pw", "10.0.0.3") == AccessControl::LoginResult::Locked, "right password refused while locked");
        require(login(ac, "alain", "hunter2hunter2", "10.0.0.3") == AccessControl::LoginResult::Locked, "the address is locked too");
        require(login(ac, "alain", "hunter2hunter2", "10.0.0.9", &token) == AccessControl::LoginResult::Ok, "another address, another user: fine");
        fake = fake.addSecs(AccessControl::kLockoutBaseSecs + 1);
        require(login(ac, "op", "wrong", "10.0.0.3", nullptr, &retry) == AccessControl::LoginResult::Locked, "a miss after the lock locks again");
        require(retry > AccessControl::kLockoutBaseSecs, "and for twice as long");
        fake = fake.addSecs(AccessControl::kLockoutMaxSecs + 1);
        require(login(ac, "op", "operator-pw", "10.0.0.3", &token) == AccessControl::LoginResult::Ok, "lock expires; success clears it");
        require(login(ac, "op", "wrong", "10.0.0.3") == AccessControl::LoginResult::BadCredentials, "counter was reset by the success");

        // The name is locked for the address that missed, not for its owner
        // somewhere else: five wrong passwords from one address used to keep
        // the account from logging in anywhere.
        for (int i = 0; i < AccessControl::kLockoutFailures; i++) login(ac, "alain", "wrong", "10.0.1.1");
        require(login(ac, "alain", "hunter2hunter2", "10.0.1.1") == AccessControl::LoginResult::Locked, "locked where the misses came from");
        require(login(ac, "alain", "hunter2hunter2", "10.0.1.2", &token) == AccessControl::LoginResult::Ok, "the owner logs in from elsewhere");
        // Spread over many addresses the name locks for everyone, at fifty.
        fake = fake.addSecs(AccessControl::kLockoutWindowSecs + AccessControl::kLockoutMaxSecs + 2);
        ac.expireSessions();   // prunes the counters that no longer count
        for (int i = 0; i < AccessControl::kLockoutNameFailures - 1; i++)
            require(login(ac, "alain", "wrong", QString("10.2.%1.%2").arg(i / 200).arg(i % 200 + 1)) == AccessControl::LoginResult::BadCredentials,
                    "a miss from a fresh address");
        require(login(ac, "alain", "wrong", "10.3.0.1") == AccessControl::LoginResult::Locked, "the fiftieth miss locks the name");
        require(login(ac, "alain", "hunter2hunter2", "10.3.0.2") == AccessControl::LoginResult::Locked, "from every address");
        fake = fake.addSecs(AccessControl::kLockoutWindowSecs + AccessControl::kLockoutMaxSecs + 2);
        ac.expireSessions();
        require(login(ac, "alain", "hunter2hunter2", "10.3.0.2", &token) == AccessControl::LoginResult::Ok, "and that lock expires too");

        // A login name no account can have: a miss for the address, and not
        // a word of it in the audit log (a line break in it forged a line).
        require(!AccessControl::validName("bob\n") && !AccessControl::validName("a b") && AccessControl::validName("bob"), "names: no newline, no space");
        require(login(ac, "x@9.9.9.9\n2026-01-01T00:00:00Z login alain@1.2.3.4 admin", "p", "10.4.0.1") == AccessControl::LoginResult::BadCredentials,
                "a forged name is a wrong login");
        require(login(ac, QString(100000, 'A'), "p", "10.4.0.1") == AccessControl::LoginResult::BadCredentials, "so is a huge one");
        {
            const QString log = readAll(dir + "/audit.log");
            require(!log.contains("alain@1.2.3.4") && !log.contains("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")
                    && log.contains(" login-failed ?@10.4.0.1"), "neither is written to the audit log");
        }
        ac.audit("test", "who with\nnewline@1.1.1.1", "detail");
        require(readAll(dir + "/audit.log").contains(" test who_with_newline@1.1.1.1 detail"), "who cannot break an audit line");
        // An IPv6 client has a /64 of addresses: counted as one.
        for (int i = 1; i <= AccessControl::kLockoutFailures; i++) login(ac, "nobody", "wrong", QString("2001:db8:1:2::%1").arg(i));
        require(ac.loginPrecheck("nobody2", "2001:db8:1:2::ffff").locked && !ac.loginPrecheck("nobody2", "2001:db8:1:3::1").locked,
                "an IPv6 /64 is one address to the lockout");
        // No more than kMaxSessionsPerUser sessions an account.
        for (int i = 0; i < AccessControl::kMaxSessionsPerUser + 5; i++)
            require(login(ac, "op", "operator-pw", "10.5.0.1", &token) == AccessControl::LoginResult::Ok, "login in a loop");
        {
            int mine = 0;
            const QList<AccessSession> all = ac.sessions();
            for (const AccessSession &x : all) if (x.userId == op.id) mine++;
            require(mine == AccessControl::kMaxSessionsPerUser && ac.resolveSession(token).authenticated, "the oldest sessions made room");
        }

        // Setup lockout is per address.
        require(!ac.setupLocked("10.0.0.5", &retry), "setup not locked");
        for (int i = 0; i < AccessControl::kLockoutFailures; i++) ac.setupFailed("10.0.0.5");
        require(ac.setupLocked("10.0.0.5", &retry) && retry > 0, "setup attempts lock after five misses");
        require(!ac.setupLocked("10.0.0.6", &retry), "another address is not locked");

        // --- API tokens ---
        QByteArray apiToken;
        const QString tokId = ac.createToken(op.id, "logger", &apiToken, &err);
        require(!tokId.isEmpty() && apiToken.size() == 43, qPrintable("token created: " + err));
        AccessPrincipal tp = ac.resolveToken(apiToken);
        require(tp.authenticated && tp.name == "op" && tp.via == "token", "bearer token resolves");
        require(!ac.resolveToken("Bearer nope").authenticated, "unknown bearer is anonymous");
        require(ac.user(op.id).tokens.size() == 1 && ac.user(op.id).tokens.first().name == "logger", "token listed");
        require(!readAll(dir + "/users.json").contains(apiToken), "users.json holds the token hash only");
        require(ac.revokeToken(op.id, tokId), "revoke");
        require(!ac.resolveToken(apiToken).authenticated, "revoked token is dead");
        require(!ac.revokeToken(op.id, tokId), "revoking twice fails");

        // --- removing a user ends everything of theirs ---
        require(login(ac, "op", "operator-pw", "10.0.0.2", &token) == AccessControl::LoginResult::Ok, "login 4");
        require(ac.removeUser(op.id), "remove");
        require(!ac.resolveSession(token).authenticated, "removed user's session is gone");
        require(ac.userCount() == 1, "one user left");
        require(!ac.removeUser(op.id), "removing twice fails");

        // --- audit log ---
        const QString audit = readAll(dir + "/audit.log");
        require(audit.contains(" setup alain@10.0.0.1"), "setup audited");
        require(audit.contains(" login op@10.0.0.2 operate"), "login audited with the role");
        require(audit.contains(" login-failed op@10.0.0.3"), "miss audited");
        require(audit.contains(" login-locked op@10.0.0.3"), "lock audited");
        require(audit.contains(" logout op@10.0.0.2"), "logout audited");
        require(audit.contains(" token-created op@-"), "token audited");
        const QFile::Permissions aperms = QFileInfo(dir + "/audit.log").permissions();
        require(!(aperms & (QFileDevice::ReadGroup | QFileDevice::ReadOther)), "audit.log is owner-only");
    }

    // --- recovery: --shared-reset-admin brings the setup code back ---
    {
        AccessControl ac(dir);
        ac.setIterations(kIters);
        require(ac.load(&err), "reload for recovery");
        require(ac.hasAdmin() && ac.setupCode().isEmpty(), "no code while an admin exists");
        QByteArray token;
        require(login(ac, "alain", "hunter2hunter2", "10.0.0.1", &token) == AccessControl::LoginResult::Ok, "admin logs in");
        ac.enableRecovery();
        const QString code = ac.setupCode();
        require(!code.isEmpty() && ac.recoveryMode(), "recovery shows a code");
        require(ac.setupCodeMatches(code), "recovery code matches");
        // The existing admin forgot the password: same name, new password.
        const QString id = ac.setupAdmin("alain", AccessControl::hashPassword("new-password-1", kIters), "", "10.0.0.1", &err);
        require(!id.isEmpty(), qPrintable("recovery reset: " + err));
        require(!ac.recoveryMode() && ac.setupCode().isEmpty(), "recovery ends with the reset");
        require(!ac.resolveSession(token).authenticated, "old sessions of the reset account are gone");
        require(login(ac, "alain", "new-password-1", "10.0.0.1") == AccessControl::LoginResult::Ok, "new password works");
        require(login(ac, "alain", "hunter2hunter2", "10.0.0.1") == AccessControl::LoginResult::BadCredentials, "old password is gone");
        require(ac.userCount() == 1, "no account was added");
        // A new name in recovery adds a second admin.
        ac.enableRecovery();
        require(!ac.setupAdmin("rescue", AccessControl::hashPassword("rescue-pw-123", kIters), "", "10.0.0.1", &err).isEmpty(), "recovery adds an admin");
        require(ac.userByName("rescue").role == Access::Role::Admin && ac.userCount() == 2, "second admin");
        require(readAll(dir + "/audit.log").contains(" setup-reset alain@10.0.0.1"), "reset audited");
    }

    // --- the audit log read back, newest first, a page at a time ---
    {
        require(Access::auditKind("key-down") == "tx" && Access::auditKind("unkey") == "tx"
                && Access::auditKind("seat-take") == "seat" && Access::auditKind("reservation-add") == "seat"
                && Access::auditKind("login-failed") == "login" && Access::auditKind("logout") == "login"
                && Access::auditKind("log-clear") == "log" && Access::auditKind("qso-edit") == "log"
                && Access::auditKind("user-created") == "admin" && Access::auditKind("users-export") == "admin"
                && Access::auditKind("nonsense") == "", "every event belongs to a family");
        const QString adir = tmp.filePath("audit");
        AccessControl ac(adir);
        require(ac.load(&err), "audit: load");
        AccessControl::AuditQuery q;
        require(ac.auditPage(q).entries.isEmpty() && ac.auditPage(q).next == 0, "no log yet: nothing, and nothing before it");

        const QDateTime t0 = QDateTime::fromString("2026-11-24T12:00:00Z", Qt::ISODate);
        int n = 0;
        ac.setClock([&] { return t0.addSecs(n); });
        for (n = 0; n < 200; n++) {
            if (n % 2) ac.audit("key-down", AccessControl::who("op", "10.0.0.2"), QString("14.074.%1 USB").arg(n, 3, 10, QChar('0')));
            else ac.audit("connect", AccessControl::who(n % 4 ? "Ann" : "anonymous", "2001:db8::1"), "listen");
        }
        AccessControl::AuditPage p = ac.auditPage(q);
        require(p.entries.size() == 100 && p.next > 0, "a page, with more to come");
        const AuditEntry e = p.entries.first();
        require(e.time == t0.addSecs(199) && e.event == "key-down" && e.kind == "tx" && e.name == "op" && e.ip == "10.0.0.2"
                && e.detail == "14.074.199 USB", "newest first, the line in its parts");
        require(p.entries.at(1).name == "Ann" && p.entries.at(1).ip == "2001:db8::1", "an IPv6 address is whole");
        require(p.reached == t0.addSecs(100), "reached: the oldest line looked at");
        const QJsonObject ej = e.toJson();
        require(ej["time"].toString() == "2026-11-24T12:03:19Z" && ej["kind"].toString() == "tx", "the JSON shape");
        q.before = p.next;
        p = ac.auditPage(q);
        require(p.entries.size() == 100 && p.entries.first().time == t0.addSecs(99) && p.entries.last().time == t0, "the page before it");
        require(p.next == 0, "and the log begins there");

        // Filters.
        q = AccessControl::AuditQuery();
        q.kind = "tx";
        p = ac.auditPage(q);
        require(p.entries.size() == 100 && p.entries.last().time == t0.addSecs(1) && p.next > 0, "by kind");
        q.before = p.next;
        p = ac.auditPage(q);
        require(p.entries.isEmpty() && p.next == 0, "nothing of it is left, and it says so");
        q = AccessControl::AuditQuery();
        q.name = "ANN";
        p = ac.auditPage(q);
        require(p.entries.size() == 50 && p.entries.first().name == "Ann" && p.next == 0, "by name, ignoring case");
        q.name = "An";
        require(ac.auditPage(q).entries.isEmpty(), "the whole name");
        q.name = "op"; q.kind = "seat";
        p = ac.auditPage(q);
        require(p.entries.isEmpty() && p.next == 0 && p.reached == t0, "both, matching nothing: it looked at all of it");

        // A bounded look at a time, whatever the size: every line once, in order.
        for (int scan : {60, 61, 100, 137, 1000, 4096}) {
            q = AccessControl::AuditQuery();
            q.scanBytes = scan; q.limit = 7;
            int seen = 0, calls = 0;
            QDateTime last = t0.addSecs(1000);
            do {
                p = ac.auditPage(q);
                require(p.entries.size() <= 7, "the limit holds");
                for (const AuditEntry &x : p.entries) {
                    require(x.time == t0.addSecs(199 - seen), "in order, none twice, none missing");
                    last = x.time;
                    seen++;
                }
                require(p.next == 0 || p.next < (q.before ? q.before : 1 << 30), "each page goes further back");
                q.before = p.next;
                calls++;
            } while (p.next > 0 && calls < 10000);
            require(seen == 200 && last == t0, "every line, whatever the piece it was read in");
        }

        // Lines that are not ours, a cut one at the end, and a log pruned
        // under a page that was being read.
        {
            QFile f(adir + "/audit.log");
            require(f.open(QIODevice::WriteOnly | QIODevice::Truncate), "rewrite the log");
            f.write("2026-11-24T12:00:00Z login ann@10.0.0.1 operate\n"
                    "\n"
                    "garbage\n"
                    "not-a-time login ann@10.0.0.1 x\n"
                    " leading blank\n"
                    "2026-11-24T12:00:01Z logout ann@-\r\n"
                    "2026-11-24T12:00:02Z onair - K1FM (station call)\n"
                    "2026-11-24T12:00:03Z conn");
        }
        q = AccessControl::AuditQuery();
        q.before = 100000;
        p = ac.auditPage(q);
        require(p.entries.size() == 3 && p.next == 0, "the lines that are whole");
        require(p.entries.at(0).event == "onair" && p.entries.at(0).name == "-" && p.entries.at(0).detail == "K1FM (station call)", "the server's own line");
        require(p.entries.at(1).event == "logout" && p.entries.at(1).ip.isEmpty() && p.entries.at(1).detail.isEmpty(), "no address, no detail, a CRLF");
    }

    // --- activity: when an account was last here and last on the air ---
    {
        const QString adir = tmp.filePath("activity");
        const QDateTime t0 = QDateTime::fromString("2026-11-24T12:00:00Z", Qt::ISODate);
        QDateTime t = t0;
        QString id, idle;
        QByteArray token, api;
        {
            AccessControl ac(adir);
            ac.setIterations(kIters);
            ac.setClock([&] { return t; });
            require(ac.load(&err), "activity: load");
            id = ac.addUser("op", AccessControl::hashPassword("operator-pw", kIters), Access::Role::Operate, "", &err);
            idle = ac.addUser("idle", AccessControl::hashPassword("operator-pw", kIters), Access::Role::Operate, "", &err);
            require(!ac.user(id).lastSeen.isValid() && !ac.user(id).lastTx.isValid(), "a new account has been nowhere");
            require(login(ac, "op", "operator-pw", "10.0.0.2", &token) == AccessControl::LoginResult::Ok, "login");
            require(ac.user(id).lastSeen == t0, "a login is a sighting");
            t = t0.addSecs(60);
            ac.noteSeen(id);
            require(ac.user(id).lastSeen == t0, "kept to five minutes");
            ac.noteSeen(id, true);
            require(ac.user(id).lastSeen == t, "unless exact");
            t = t0.addSecs(3600);
            require(ac.resolveSession(token).authenticated && ac.user(id).lastSeen == t, "a request with the session is one");
            ac.createToken(id, "script", &api);
            t = t0.addSecs(7200);
            require(ac.resolveToken(api).authenticated && ac.user(id).lastSeen == t0.addSecs(3600), "a script's is not");
            ac.noteTx(id, "14.074.000  USB");
            require(ac.user(id).lastTx == t && ac.user(id).lastTxOn == "14.074.000 USB", "a transmission");
            ac.noteSeen("nope"); ac.noteTx("", "x");
            ac.expireSessions();
            const QJsonObject j = ac.user(id).toJson(false);
            require(j["lastTx"].toString() == "2026-11-24T14:00:00Z" && j["lastTxOn"].toString() == "14.074.000 USB"
                    && j["lastSeen"].toString() == "2026-11-24T13:00:00Z", "in what the admins get");
            const QJsonObject pj = ac.resolveSession(token).toJson();
            require(!pj.contains("lastSeen") && !pj.contains("lastTx"), "not in what the account sees of itself");
            require(!QJsonDocument(ac.exportUsers()).toJson().contains("lastTx"), "nor in the exported list");
        }
        {
            AccessControl ac(adir);
            require(ac.load(&err), "activity: reload");
            require(ac.user(id).lastTx == t0.addSecs(7200) && ac.user(id).lastTxOn == "14.074.000 USB"
                    && ac.user(id).lastSeen == t0.addSecs(3600), "kept across a restart");
            require(!ac.user(idle).lastTx.isValid() && !ac.user(idle).lastSeen.isValid(), "never is never");
        }
        // Accounts written by a server that kept neither: from the sessions
        // and the audit log, once.
        const auto strip = [&](const QString &key) {
            QFile f(adir + "/users.json");
            require(f.open(QIODevice::ReadOnly), "read users.json");
            QJsonObject root = QJsonDocument::fromJson(f.readAll()).object();
            f.close();
            QJsonArray arr = root["users"].toArray();
            for (int i = 0; i < arr.size(); i++) {
                QJsonObject o = arr.at(i).toObject();
                for (const char *k : {"lastSeen", "lastTx", "lastTxOn"}) o.remove(k);
                if (!key.isEmpty()) o[key] = "";
                arr[i] = o;
            }
            root["users"] = arr;
            require(f.open(QIODevice::WriteOnly | QIODevice::Truncate), "write users.json");
            f.write(QJsonDocument(root).toJson());
        };
        {
            QFile f(adir + "/audit.log");
            require(f.open(QIODevice::WriteOnly | QIODevice::Truncate), "a log of its own");
            f.write("2026-10-01T10:00:00Z key-down idle@10.0.0.9 3.573.000 USB\n"     // another 'idle', before this one was made
                    "2026-11-24T12:30:00Z key-down OP@10.0.0.2 7.074.000 USB\n"
                    "2026-11-24T12:30:12Z key-up op@10.0.0.2 12.0 s\n"
                    "2026-11-24T12:45:00Z tx op@10.0.0.2 cw 7.030.000 CW\n"
                    "2026-11-24T12:50:00Z key-down rigctld@127.0.0.1 7.030.000 CW\n");
        }
        strip(QString());
        {
            AccessControl ac(adir);
            require(ac.load(&err), "activity: an old users.json");
            require(ac.user(id).lastTx == t0.addSecs(45 * 60) && ac.user(id).lastTxOn == "cw 7.030.000 CW", "the last transmission, from the log");
            require(ac.user(id).lastSeen == t0.addSecs(3600), "last seen, from its session");
            require(!ac.user(idle).lastTx.isValid(), "a namesake's from before the account is not this one's");
            ac.expireSessions();
            require(readAll(adir + "/users.json").contains("cw 7.030.000 CW"), "and saved");
        }
        strip("lastTx");
        {
            AccessControl ac(adir);
            require(ac.load(&err) && !ac.user(id).lastTx.isValid(), "only from a file that never had it");
        }
    }

    // --- reservations: once / daily / weekly, occurrences, conflicts ---
    {
        const QString rdir = tmp.filePath("res");
        QDir().mkpath(rdir);
        Reservations rs(rdir);
        require(rs.load(&err), "reservations load on an empty directory");
        const QDateTime t0 = QDateTime::fromString("2026-11-10T20:00:00Z", Qt::ISODate).toUTC();   // a Tuesday
        Reservation once;
        once.userId = "u1"; once.start = t0; once.minutes = 120; once.title = "net";
        const QString onceId = rs.add(once, &err);
        require(!onceId.isEmpty(), qPrintable("once added: " + err));
        Reservation bad = once;
        bad.minutes = 2;
        require(rs.add(bad, &err).isEmpty() && err.contains("5 minutes"), "too short refused");
        bad = once; bad.start = QDateTime();
        require(rs.add(bad, &err).isEmpty(), "no start refused");

        // Overlaps: inside, straddling the start, straddling the end; adjacent is fine.
        Reservation clash = once;
        clash.userId = "u2"; clash.start = t0.addSecs(30 * 60); clash.minutes = 30;
        QString conflict;
        require(rs.add(clash, &err, &conflict).isEmpty() && conflict.startsWith(onceId), "a slot inside another is refused, naming it");
        clash.start = t0.addSecs(-30 * 60); clash.minutes = 60;
        require(rs.add(clash, &err).isEmpty(), "straddling the start is refused");
        clash.start = t0.addSecs(110 * 60); clash.minutes = 60;
        require(rs.add(clash, &err).isEmpty(), "straddling the end is refused");
        clash.start = t0.addSecs(120 * 60); clash.minutes = 60;
        const QString adjId = rs.add(clash, &err);
        require(!adjId.isEmpty(), "back to back is fine");
        require(rs.remove(adjId), "remove");

        // Weekly, from the Tuesday before, same time: it lands on t0 too.
        Reservation weekly;
        weekly.userId = "u3"; weekly.start = t0.addDays(-7); weekly.minutes = 60; weekly.repeat = Reservation::Weekly;
        require(rs.add(weekly, &err, &conflict).isEmpty() && conflict.startsWith(onceId), "a weekly slot that hits a one-off is refused");
        weekly.start = t0.addDays(-7).addSecs(3 * 3600);   // 23:00 Tuesdays: clear of 20:00-22:00
        const QString weeklyId = rs.add(weekly, &err, &conflict);
        require(!weeklyId.isEmpty(), qPrintable("weekly added: " + err + " " + conflict));
        Reservation daily;
        daily.userId = "u4"; daily.start = t0.addDays(1).addSecs(-14 * 3600); daily.minutes = 30;   // 06:00 every day
        daily.repeat = Reservation::Daily; daily.until = t0.addDays(10);
        const QString dailyId = rs.add(daily, &err, &conflict);
        require(!dailyId.isEmpty(), qPrintable("daily added: " + err + " " + conflict));
        Reservation dailyClash = daily;
        dailyClash.userId = "u5"; dailyClash.start = t0.addDays(3).addSecs(-14 * 3600 + 600);   // 06:10 three days on
        require(rs.add(dailyClash, &err, &conflict).isEmpty() && conflict.startsWith(dailyId), "a one-off inside a daily slot is refused");

        // With the caller's clock: the year is counted from now for a slot
        // that began long ago (checked from its own start, a weekly slot two
        // years old met nothing still to come), and a one-off that is over
        // is refused.
        {
            const QDateTime now = t0.addDays(1);
            Reservation old;
            old.userId = "u6"; old.start = t0.addDays(-7 * 110).addSecs(3 * 3600 + 600); old.minutes = 30; old.repeat = Reservation::Weekly;
            require(rs.add(old, &err, &conflict, now).isEmpty() && conflict.startsWith(weeklyId), "a weekly slot two years old still meets next week's");
            Reservation past;
            past.userId = "u6"; past.start = t0.addDays(-3); past.minutes = 60;
            require(rs.add(past, &err, &conflict, now).isEmpty() && err.contains("over"), "a one-off already over is refused");
        }

        // Occurrences in a window, soonest first.
        const QList<Occurrence> week = rs.occurrences(t0, t0.addDays(7));
        int onceN = 0, weeklyN = 0, dailyN = 0;
        for (const Occurrence &o : week) {
            if (o.res.id == onceId) onceN++;
            else if (o.res.id == weeklyId) weeklyN++;
            else if (o.res.id == dailyId) dailyN++;
        }
        require(onceN == 1 && weeklyN == 1 && dailyN == 7, "one-off once, weekly once (next Tue 23:00 is past the window), daily seven times in a week");
        require(week.first().res.id == onceId, "sorted: the 20:00 slot comes first");
        require(rs.occurrences(t0.addDays(20), t0.addDays(27)).size() == 1, "the daily slot ends at its until date; weekly goes on");

        // Active / next.
        require(rs.activeAt(t0.addSecs(600)).res.id == onceId, "active inside the one-off");
        require(!rs.activeAt(t0.addSecs(2 * 3600)).valid(), "not active at its end");
        require(rs.activeAt(t0.addSecs(3 * 3600 + 60)).res.id == weeklyId, "weekly active on its day");
        require(rs.activeAt(t0.addDays(14).addSecs(3 * 3600 + 60)).res.id == weeklyId, "and two weeks on");
        require(!rs.activeAt(t0.addDays(1).addSecs(3 * 3600 + 60)).valid(), "but not the day after");
        const Occurrence nxt = rs.activeAt(t0.addSecs(-1)).valid() ? Occurrence() : rs.nextAfter(t0.addSecs(-300), 600);
        require(nxt.valid() && nxt.res.id == onceId && nxt.start == t0, "nextAfter finds the slot five minutes ahead");
        require(!rs.nextAfter(t0.addSecs(-3600), 600).valid(), "nothing within ten minutes an hour before");
        require(rs.nextAfter(t0.addSecs(2 * 3600), 3600).res.id == weeklyId, "the next after the one-off is the weekly one");

        // Persistence and removal by account.
        {
            Reservations rs2(rdir);
            require(rs2.load(&err) && rs2.list().size() == 3, "reservations survive a reload");
            require(rs2.get(weeklyId).repeat == Reservation::Weekly && rs2.get(dailyId).until.isValid(), "fields survive");
        }
        require(rs.removeUser("u4") == 1 && rs.list().size() == 2, "removing an account removes its slots");
        require(!rs.remove("nope"), "removing a missing one fails");
        require(Reservation::repeatFromName("WEEKLY") == Reservation::Weekly, "repeat names are case-insensitive");
        bool ok = true;
        Reservation::repeatFromName("monthly", &ok);
        require(!ok, "unknown repeat flagged");
    }

    // --- an unusable directory is reported, not ignored ---
    {
        QFile blocker(tmp.filePath("file"));
        require(blocker.open(QIODevice::WriteOnly), "blocker file");
        blocker.close();
        AccessControl ac(tmp.filePath("file/shared"));
        require(!ac.load(&err) && !err.isEmpty(), "a path under a file cannot be created");
    }

    qInfo() << "access: all checks passed";
    return 0;
}

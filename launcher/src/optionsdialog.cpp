#include "optionsdialog.h"

#include <QButtonGroup>
#include <QCheckBox>
#include <QComboBox>
#include <QDialogButtonBox>
#include <QDir>
#include <QFileDialog>
#include <QFileInfo>
#include <QFontDatabase>
#include <QFormLayout>
#include <QHBoxLayout>
#include <QLabel>
#include <QLineEdit>
#include <QPlainTextEdit>
#include <QPushButton>
#include <QRadioButton>
#include <QResizeEvent>
#include <QSpinBox>
#include <QStandardPaths>
#include <QTabWidget>
#include <QVBoxLayout>

namespace {

const char kDataDirHint[] = "wfweb's data folder";

QSpinBox *portSpin(QWidget *parent, int defaultPort)
{
    // 0 is "leave it to the server", shown in words.
    auto *spin = new QSpinBox(parent);
    spin->setRange(0, 65535);
    spin->setSpecialValueText(QStringLiteral("default (%1)").arg(defaultPort));
    spin->setMinimumWidth(130);
    return spin;
}

// A grey note under a field. A word-wrapped QLabel's size hint is a guess
// made before it knows its width (Qt aims at about four lines), so a form
// row kept that height and left a gap above and below a note that fits on
// one or two lines (Windows, at 100 % and 200 %). This one takes the height
// its text needs at the width it was given.
class NoteLabel : public QLabel
{
public:
    NoteLabel(const QString &text, QWidget *parent) : QLabel(text, parent)
    {
        setWordWrap(true);
        setAlignment(Qt::AlignLeft | Qt::AlignTop);
        setStyleSheet("color: #707070");
    }

protected:
    void resizeEvent(QResizeEvent *event) override
    {
        QLabel::resizeEvent(event);
        fit();
    }

private:
    void fit()
    {
        if (width() <= 0)
            return;
        const int h = heightForWidth(width());
        if (h > 0 && (minimumHeight() != h || maximumHeight() != h))
            setFixedHeight(h);
    }
};

QFormLayout *formIn(QWidget *page)
{
    auto *form = new QFormLayout(page);
    form->setFieldGrowthPolicy(QFormLayout::AllNonFixedFieldsGrow);
    form->setVerticalSpacing(8);
    return form;
}

} // namespace

OptionsDialog::OptionsDialog(const LaunchConfig &config, const QString &logFile, QWidget *parent)
    : QDialog(parent), m_cfg(config), m_logFile(logFile)
{
    setWindowTitle("wfweb server options");
    setWindowFlags(windowFlags() & ~Qt::WindowContextHelpButtonHint);

    auto *root = new QVBoxLayout(this);

    m_tabs = new QTabWidget(this);
    m_tabs->addTab(generalTab(), "General");
    m_tabs->addTab(radioTab(), "Radio");
    m_tabs->addTab(webTab(), "Web");
    m_tabs->addTab(rigctldTab(), "rigctld");
    m_tabs->addTab(filesTab(), "Files");
    m_tabs->addTab(sharedTab(), "Shared Station");
    m_tabs->addTab(remoteLogTab(), "Remote log");
    root->addWidget(m_tabs, 1);

    root->addWidget(new QLabel("wfweb will be started with:", this));
    m_preview = new QPlainTextEdit(this);
    m_preview->setReadOnly(true);
    m_preview->setFont(QFontDatabase::systemFont(QFontDatabase::FixedFont));
    m_preview->setFixedHeight(m_preview->fontMetrics().lineSpacing() * 3 + 14);
    m_preview->setToolTip("The same flags you could type in a console. Nothing here changes wfweb's own settings.");
    root->addWidget(m_preview);

    m_problemLabel = new QLabel(this);
    m_problemLabel->setWordWrap(true);
    m_problemLabel->setStyleSheet("color: #c62828");
    m_problemLabel->hide();
    root->addWidget(m_problemLabel);

    auto *buttons = new QDialogButtonBox(QDialogButtonBox::Ok | QDialogButtonBox::Cancel
                                         | QDialogButtonBox::RestoreDefaults, this);
    root->addWidget(buttons);
    connect(buttons, &QDialogButtonBox::accepted, this, &OptionsDialog::accept);
    connect(buttons, &QDialogButtonBox::rejected, this, &OptionsDialog::reject);
    connect(buttons->button(QDialogButtonBox::RestoreDefaults), &QPushButton::clicked,
            this, &OptionsDialog::restoreDefaults);

    toForm();

    // Every control refreshes the preview and the enabling.
    const auto changed = [this]() {
        // toForm() is filling the controls in: reading the form back now
        // would take the ones it has not reached yet for the user's choice.
        if (m_filling)
            return;
        fromForm();
        updateEnabled();
        updatePreview();
    };
    for (QLineEdit *edit : findChildren<QLineEdit *>())
        connect(edit, &QLineEdit::textChanged, this, changed);
    for (QCheckBox *check : findChildren<QCheckBox *>())
        connect(check, &QCheckBox::toggled, this, changed);
    for (QRadioButton *radio : findChildren<QRadioButton *>())
        connect(radio, &QRadioButton::toggled, this, changed);
    for (QSpinBox *spin : findChildren<QSpinBox *>())
        connect(spin, QOverload<int>::of(&QSpinBox::valueChanged), this, changed);
    connect(m_audioSystemCombo, QOverload<int>::of(&QComboBox::currentIndexChanged), this, changed);

    updateEnabled();
    updatePreview();
    // Wide enough for every tab's name: a tab bar that scrolls hides the
    // last ones. Still inside a 960 px screen (1080p at 200 %).
    m_tabs->setUsesScrollButtons(false);
    resize(qMax(640, sizeHint().width()), sizeHint().height());
}

// --- Tabs -------------------------------------------------------------------

QWidget *OptionsDialog::generalTab()
{
    auto *page = new QWidget(this);
    auto *form = formIn(page);

    QWidget *row = nullptr;
    m_settingsEdit = pathEdit(page, SaveFile, "wfweb settings file", "Settings (*.ini);;All files (*)", &row);
    m_settingsEdit->setPlaceholderText("default location");
    form->addRow("Settings file", row);
    form->addRow(QString(), note("wfweb's own settings (-s): callsign, macros, reporters and everything "
                                 "set from the web page. A separate file per radio keeps two stations apart.", page));

    m_debugCheck = new QCheckBox("Verbose debug logging", page);
    form->addRow(QString(), m_debugCheck);

    m_extraEdit = new QLineEdit(page);
    m_extraEdit->setPlaceholderText("anything else from wfweb --help");
    form->addRow("Extra arguments", m_extraEdit);
    form->addRow(QString(), note("Added last, as typed. Only needed for an option that has no field here.", page));
    return page;
}

QWidget *OptionsDialog::radioTab()
{
    auto *page = new QWidget(this);
    auto *form = formIn(page);

    m_audioSystemCombo = new QComboBox(page);
    m_audioSystemCombo->addItem("As in wfweb's settings (Qt audio unless changed)", -1);
    m_audioSystemCombo->addItem("Qt audio", 0);
    m_audioSystemCombo->addItem("PortAudio", 1);
    m_audioSystemCombo->addItem("RtAudio", 2);
    form->addRow("Audio system", m_audioSystemCombo);

    m_lanControlSpin = portSpin(page, 50001);
    m_lanSerialSpin = portSpin(page, 50002);
    m_lanAudioSpin = portSpin(page, 50003);
    form->addRow("LAN control port", m_lanControlSpin);
    form->addRow("LAN serial port", m_lanSerialSpin);
    form->addRow("LAN audio port", m_lanAudioSpin);
    m_lanPortsNote = note(QString(), page);
    form->addRow(QString(), m_lanPortsNote);
    return page;
}

QWidget *OptionsDialog::webTab()
{
    auto *page = new QWidget(this);
    auto *form = formIn(page);

    QWidget *row = nullptr;
    m_certEdit = pathEdit(page, OpenFile, "HTTPS certificate", "Certificates (*.pem *.crt *.cer);;All files (*)", &row);
    m_certEdit->setPlaceholderText("wfweb's own self-signed certificate");
    form->addRow("Certificate", row);
    m_keyEdit = pathEdit(page, OpenFile, "Private key", "Keys (*.pem *.key);;All files (*)", &row);
    m_keyEdit->setPlaceholderText("goes with the certificate");
    form->addRow("Private key", row);
    form->addRow(QString(), note("Optional. With a certificate of your own (PEM, key not encrypted; the "
                                 "certificate file may carry its chain) the browser stops warning. "
                                 "The web port and the name tag are on the main window.", page));
    return page;
}

QWidget *OptionsDialog::rigctldTab()
{
    auto *page = new QWidget(this);
    auto *form = formIn(page);

    m_rigCtlGroup = new QButtonGroup(this);
    auto *asSettings = new QRadioButton("As in wfweb's settings", page);
    auto *on = new QRadioButton("On, port", page);
    auto *off = new QRadioButton("Off", page);
    m_rigCtlGroup->addButton(asSettings, int(LaunchConfig::FromSettings));
    m_rigCtlGroup->addButton(on, int(LaunchConfig::On));
    m_rigCtlGroup->addButton(off, int(LaunchConfig::Off));

    m_rigCtlPortSpin = new QSpinBox(page);
    m_rigCtlPortSpin->setRange(1, 65535);
    auto *onRow = new QHBoxLayout;
    onRow->addWidget(on);
    onRow->addWidget(m_rigCtlPortSpin);
    onRow->addStretch(1);

    form->addRow("Hamlib rigctld", asSettings);
    form->addRow(QString(), onRow);
    form->addRow(QString(), off);

    m_rigCtlBindAllCheck = new QCheckBox("Accept connections from other computers (all interfaces)", page);
    form->addRow(QString(), m_rigCtlBindAllCheck);
    form->addRow(QString(), note("rigctld lets logging and digital mode programs (WSJT-X, Log4OM, N1MM...) "
                                 "control the radio through wfweb: choose \"Hamlib NET rigctl\" there and "
                                 "this port. It has no password, so other computers are refused unless "
                                 "the box above is ticked.", page));
    return page;
}

QWidget *OptionsDialog::filesTab()
{
    auto *page = new QWidget(this);
    auto *form = formIn(page);

    QWidget *row = nullptr;
    m_logbookEdit = pathEdit(page, SaveFile, "QSO logbook", "ADIF (*.adi *.adif);;All files (*)", &row);
    m_logbookEdit->setPlaceholderText(QStringLiteral("logbook.adi in %1").arg(kDataDirHint));
    form->addRow("Logbook", row);
    m_sstvEdit = pathEdit(page, Directory, "SSTV pictures", QString(), &row);
    m_sstvEdit->setPlaceholderText(QStringLiteral("sstv in %1").arg(kDataDirHint));
    form->addRow("SSTV pictures", row);
    m_contestEdit = pathEdit(page, Directory, "Contest sessions", QString(), &row);
    m_contestEdit->setPlaceholderText(QStringLiteral("contests in %1").arg(kDataDirHint));
    form->addRow("Contests", row);
    form->addRow(QString(), note("Leave empty to keep them where wfweb puts them.", page));
    return page;
}

QWidget *OptionsDialog::sharedTab()
{
    auto *page = new QWidget(this);
    auto *form = formIn(page);

    m_sharedCheck = new QCheckBox("Shared Station: accounts, login and access control", page);
    form->addRow(QString(), m_sharedCheck);
    form->addRow(QString(), note("For a club or multi-operator station reached on its LAN or over a VPN, "
                                 "never from the public internet. On the first start the log shows a "
                                 "setup code: enter it in the browser to create the administrator.", page));

    m_sharedDirEdit = pathEdit(page, Directory, "Shared Station data", QString(), &m_sharedDirRow);
    m_sharedDirEdit->setPlaceholderText(QStringLiteral("shared in %1").arg(kDataDirHint));
    form->addRow("Accounts folder", m_sharedDirRow);

    m_trustProxyEdit = new QLineEdit(page);
    m_trustProxyEdit->setPlaceholderText("none, e.g. 192.168.1.10 or 10.0.0.0/24");
    m_trustProxyEdit->setToolTip("Reverse proxy address(es), comma separated, whose X-Forwarded-For / "
                                 "X-Forwarded-Proto headers are believed. Leave empty without a proxy.");
    form->addRow("Trusted proxy", m_trustProxyEdit);

    m_resetAdminCheck = new QCheckBox("Reset an administrator at the next start", page);
    m_resetAdminCheck->setToolTip("For a lost admin password. The next start shows a setup code in the log; "
                                  "enter it in the browser with the account to reset, or a new admin name. "
                                  "Applies to one start only.");
    form->addRow(QString(), m_resetAdminCheck);
    return page;
}

QWidget *OptionsDialog::remoteLogTab()
{
    auto *page = new QWidget(this);
    auto *form = formIn(page);

    m_remoteLogGroup = new QButtonGroup(this);
    auto *asSettings = new QRadioButton("As in wfweb's settings", page);
    auto *on = new QRadioButton("On, send to", page);
    auto *off = new QRadioButton("Off", page);
    m_remoteLogGroup->addButton(asSettings, int(LaunchConfig::FromSettings));
    m_remoteLogGroup->addButton(on, int(LaunchConfig::On));
    m_remoteLogGroup->addButton(off, int(LaunchConfig::Off));

    m_remoteLogEdit = new QLineEdit(page);
    m_remoteLogEdit->setPlaceholderText("127.0.0.1:2237");
    auto *onRow = new QHBoxLayout;
    onRow->addWidget(on);
    onRow->addWidget(m_remoteLogEdit, 1);

    form->addRow("Remote logger", asSettings);
    form->addRow(QString(), onRow);
    form->addRow(QString(), off);

    m_remoteLogDecodesCheck = new QCheckBox("Also forward FT8 / FT4 decodes", page);
    form->addRow(QString(), m_remoteLogDecodesCheck);
    form->addRow(QString(), note("Every logged QSO is sent to a logging program that listens for the "
                                 "WSJT-X UDP protocol (GridTracker, JTAlert, Log4OM...). "
                                 "Port 2237 when none is given.", page));
    return page;
}

// --- Helpers ----------------------------------------------------------------

QLineEdit *OptionsDialog::pathEdit(QWidget *parent, PathKind kind, const QString &title,
                                   const QString &filter, QWidget **row)
{
    auto *holder = new QWidget(parent);
    auto *layout = new QHBoxLayout(holder);
    layout->setContentsMargins(0, 0, 0, 0);
    auto *edit = new QLineEdit(holder);
    edit->setClearButtonEnabled(true);
    auto *browse = new QPushButton("Browse…", holder);
    layout->addWidget(edit, 1);
    layout->addWidget(browse);
    *row = holder;

    connect(browse, &QPushButton::clicked, this, [this, edit, kind, title, filter]() {
        const QString current = edit->text().trimmed();
        QString start = QStandardPaths::writableLocation(QStandardPaths::DocumentsLocation);
        if (!current.isEmpty())
            start = kind == Directory ? current : QFileInfo(current).absolutePath();
        QString picked;
        switch (kind) {
        case OpenFile:
            picked = QFileDialog::getOpenFileName(this, title, start, filter);
            break;
        case SaveFile:
            // The server creates the file; an existing one is the usual pick.
            picked = QFileDialog::getSaveFileName(this, title, start, filter, nullptr,
                                                  QFileDialog::DontConfirmOverwrite);
            break;
        case Directory:
            picked = QFileDialog::getExistingDirectory(this, title, start);
            break;
        }
        if (!picked.isEmpty())
            edit->setText(QDir::toNativeSeparators(picked));
    });
    return edit;
}

QLabel *OptionsDialog::note(const QString &text, QWidget *parent)
{
    return new NoteLabel(text, parent);
}

QString OptionsDialog::absolutePath(const QString &text)
{
    // The server resolves paths against its working directory; hand it
    // absolute ones so the file is where the user expects.
    const QString trimmed = text.trimmed();
    return trimmed.isEmpty() ? QString()
                             : QDir::toNativeSeparators(QFileInfo(trimmed).absoluteFilePath());
}

// --- Config <-> form --------------------------------------------------------

void OptionsDialog::toForm()
{
    m_filling = true;
    m_settingsEdit->setText(m_cfg.settingsFile);
    m_debugCheck->setChecked(m_cfg.debugLog);
    m_extraEdit->setText(m_cfg.extraArguments);

    m_audioSystemCombo->setCurrentIndex(qMax(0, m_audioSystemCombo->findData(m_cfg.audioSystem)));
    m_lanControlSpin->setValue(m_cfg.lanControlPort);
    m_lanSerialSpin->setValue(m_cfg.lanSerialPort);
    m_lanAudioSpin->setValue(m_cfg.lanAudioPort);

    m_certEdit->setText(m_cfg.certFile);
    m_keyEdit->setText(m_cfg.keyFile);

    m_rigCtlGroup->button(int(m_cfg.rigCtl))->setChecked(true);
    m_rigCtlPortSpin->setValue(m_cfg.rigCtlPort);
    m_rigCtlBindAllCheck->setChecked(m_cfg.rigCtlBindAll);

    m_logbookEdit->setText(m_cfg.logbookFile);
    m_sstvEdit->setText(m_cfg.sstvDir);
    m_contestEdit->setText(m_cfg.contestDir);

    m_sharedCheck->setChecked(m_cfg.shared);
    m_sharedDirEdit->setText(m_cfg.sharedDir);
    m_trustProxyEdit->setText(m_cfg.trustProxy);
    m_resetAdminCheck->setChecked(m_cfg.sharedResetAdminOnce);

    m_remoteLogGroup->button(int(m_cfg.remoteLog))->setChecked(true);
    m_remoteLogEdit->setText(m_cfg.remoteLogTarget);
    m_remoteLogDecodesCheck->setChecked(m_cfg.remoteLogDecodes);
    m_filling = false;
}

void OptionsDialog::fromForm()
{
    m_cfg.settingsFile = absolutePath(m_settingsEdit->text());
    m_cfg.debugLog = m_debugCheck->isChecked();
    m_cfg.extraArguments = m_extraEdit->text();

    m_cfg.audioSystem = m_audioSystemCombo->currentData().toInt();
    m_cfg.lanControlPort = m_lanControlSpin->value();
    m_cfg.lanSerialPort = m_lanSerialSpin->value();
    m_cfg.lanAudioPort = m_lanAudioSpin->value();

    m_cfg.certFile = absolutePath(m_certEdit->text());
    m_cfg.keyFile = absolutePath(m_keyEdit->text());

    m_cfg.rigCtl = LaunchConfig::Tri(m_rigCtlGroup->checkedId());
    m_cfg.rigCtlPort = m_rigCtlPortSpin->value();
    m_cfg.rigCtlBindAll = m_rigCtlBindAllCheck->isChecked();

    m_cfg.logbookFile = absolutePath(m_logbookEdit->text());
    m_cfg.sstvDir = absolutePath(m_sstvEdit->text());
    m_cfg.contestDir = absolutePath(m_contestEdit->text());

    m_cfg.shared = m_sharedCheck->isChecked();
    m_cfg.sharedDir = absolutePath(m_sharedDirEdit->text());
    m_cfg.trustProxy = m_trustProxyEdit->text().trimmed();
    m_cfg.sharedResetAdminOnce = m_cfg.shared && m_resetAdminCheck->isChecked();

    m_cfg.remoteLog = LaunchConfig::Tri(m_remoteLogGroup->checkedId());
    m_cfg.remoteLogTarget = m_remoteLogEdit->text().trimmed();
    m_cfg.remoteLogDecodes = m_remoteLogDecodesCheck->isChecked();
}

void OptionsDialog::updateEnabled()
{
    const bool lan = m_cfg.transport == LaunchConfig::Lan;
    m_lanControlSpin->setEnabled(lan);
    m_lanSerialSpin->setEnabled(lan);
    m_lanAudioSpin->setEnabled(lan);
    m_lanPortsNote->setText(lan
        ? "Change the LAN ports only when the radio's network settings were changed to match."
        : "The LAN ports apply to a radio connected over LAN (chosen on the main window).");

    m_rigCtlPortSpin->setEnabled(m_cfg.rigCtl == LaunchConfig::On);
    m_rigCtlBindAllCheck->setEnabled(m_cfg.rigCtl != LaunchConfig::Off);

    m_sharedDirRow->setEnabled(m_cfg.shared);
    m_trustProxyEdit->setEnabled(m_cfg.shared);
    m_resetAdminCheck->setEnabled(m_cfg.shared);

    m_remoteLogEdit->setEnabled(m_cfg.remoteLog == LaunchConfig::On);
    m_remoteLogDecodesCheck->setEnabled(m_cfg.remoteLog == LaunchConfig::On);
}

void OptionsDialog::updatePreview()
{
    m_preview->setPlainText(QStringLiteral("wfweb ")
                            + LaunchConfig::displayLine(m_cfg.toArguments(m_logFile)));
    m_problemLabel->hide();
}

void OptionsDialog::restoreDefaults()
{
    m_cfg.resetServerOptions();
    toForm();
    fromForm();
    updateEnabled();
    updatePreview();
}

void OptionsDialog::accept()
{
    fromForm();
    const QStringList problems = m_cfg.optionProblems();
    if (!problems.isEmpty()) {
        m_problemLabel->setText(problems.join('\n'));
        m_problemLabel->show();
        // Bring up the tab the first problem is on.
        if (m_cfg.certFile.isEmpty() != m_cfg.keyFile.isEmpty())
            m_tabs->setCurrentWidget(m_certEdit->parentWidget()->parentWidget());
        else if (m_cfg.rigCtl == LaunchConfig::On && problems.first().contains("rigctld"))
            m_tabs->setCurrentWidget(m_rigCtlPortSpin->parentWidget());
        else
            m_tabs->setCurrentWidget(m_remoteLogEdit->parentWidget());
        return;
    }
    QDialog::accept();
}

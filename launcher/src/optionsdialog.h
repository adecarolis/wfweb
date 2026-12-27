#ifndef OPTIONSDIALOG_H
#define OPTIONSDIALOG_H

// The server options that are not on the main window: everything else
// `wfweb --help` offers, one tab per subject, so nobody has to type flags
// into "Extra arguments". It edits a copy of the LaunchConfig; the main
// window takes it back on OK and saves it with the rest of the form.
//
// Like the main window, it only composes flags: nothing here writes the
// server's own settings.

#include <QDialog>

#include "launchconfig.h"

class QButtonGroup;
class QCheckBox;
class QComboBox;
class QLabel;
class QLineEdit;
class QPlainTextEdit;
class QSpinBox;
class QTabWidget;

class OptionsDialog : public QDialog
{
    Q_OBJECT
public:
    // logFile is only for the command line preview.
    OptionsDialog(const LaunchConfig &config, const QString &logFile, QWidget *parent = nullptr);

    // The configuration as edited; valid after exec() returned Accepted.
    LaunchConfig config() const { return m_cfg; }

    void accept() override;

private:
    enum PathKind { OpenFile, SaveFile, Directory };

    QWidget *generalTab();
    QWidget *radioTab();
    QWidget *webTab();
    QWidget *rigctldTab();
    QWidget *filesTab();
    QWidget *sharedTab();
    QWidget *remoteLogTab();

    // A line edit with a Browse button; the row widget is returned through
    // *row for the form layout.
    QLineEdit *pathEdit(QWidget *parent, PathKind kind, const QString &title,
                        const QString &filter, QWidget **row);
    static QLabel *note(const QString &text, QWidget *parent);
    static QString absolutePath(const QString &text);

    void toForm();
    void fromForm();
    void updateEnabled();
    void updatePreview();
    void restoreDefaults();

    LaunchConfig m_cfg;
    QString m_logFile;
    bool m_filling = false;   // toForm() is setting the controls

    QTabWidget *m_tabs = nullptr;
    QPlainTextEdit *m_preview = nullptr;
    QLabel *m_problemLabel = nullptr;

    // General
    QLineEdit *m_settingsEdit = nullptr;
    QCheckBox *m_debugCheck = nullptr;
    QLineEdit *m_extraEdit = nullptr;

    // Radio
    QComboBox *m_audioSystemCombo = nullptr;
    QSpinBox *m_lanControlSpin = nullptr;
    QSpinBox *m_lanSerialSpin = nullptr;
    QSpinBox *m_lanAudioSpin = nullptr;
    QLabel *m_lanPortsNote = nullptr;

    // Web
    QLineEdit *m_certEdit = nullptr;
    QLineEdit *m_keyEdit = nullptr;

    // rigctld
    QButtonGroup *m_rigCtlGroup = nullptr;
    QSpinBox *m_rigCtlPortSpin = nullptr;
    QCheckBox *m_rigCtlBindAllCheck = nullptr;

    // Files
    QLineEdit *m_logbookEdit = nullptr;
    QLineEdit *m_sstvEdit = nullptr;
    QLineEdit *m_contestEdit = nullptr;

    // Shared Station
    QCheckBox *m_sharedCheck = nullptr;
    QLineEdit *m_sharedDirEdit = nullptr;
    QWidget *m_sharedDirRow = nullptr;
    QLineEdit *m_trustProxyEdit = nullptr;
    QCheckBox *m_resetAdminCheck = nullptr;

    // Remote logging
    QButtonGroup *m_remoteLogGroup = nullptr;
    QLineEdit *m_remoteLogEdit = nullptr;
    QCheckBox *m_remoteLogDecodesCheck = nullptr;
};

#endif // OPTIONSDIALOG_H

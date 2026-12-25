pragma ComponentBehavior: Bound
import QtQuick
import qs.Commons
import qs.Commons as Commons
import qs.Ui

Column {
  id: loginPane

  required property var panel
  readonly property alias logoutKeptVisible: logoutKeptBox.visible
  signal returnFocusRequested()

  function focusLogoutRetry() {
    logoutRetryLabel.forceActiveFocus()
  }

  visible: loginPane.panel.needsLogin
  spacing: Style.space(10)

  PanelHero {
    width: parent.width
    title: "LINE"
    meta: loginPane.panel.loginStatus === "qr" ? loginPane.panel.tr("login.qr")
      : (loginPane.panel.loginStatus === "pin" ? loginPane.panel.tr("login.pin")
      : (loginPane.panel.loginStatus === "error" ? loginPane.panel.tr("login.error")
      : (loginPane.panel.loginStatus === "idle" ? loginPane.panel.tr("login.idle")
      : loginPane.panel.tr("login.starting"))))
    detail: loginPane.panel.loginStatus === "qr" ? loginPane.panel.tr("login.qr.detail")
      : (loginPane.panel.loginStatus === "pin" ? loginPane.panel.tr("login.pin.detail")
      : (loginPane.panel.loginStatus === "error" ? loginPane.panel.loginErrorDetail()
      : (loginPane.panel.loginStatus === "idle" ? loginPane.panel.tr("login.idle.detail")
      : loginPane.panel.tr("login.starting.detail"))))
    foreground: loginPane.panel.foreground
    fontFamily: loginPane.panel.fontFamily
    iconComponent: Component {
      Text {
        textFormat: Text.PlainText
        text: "󰭹"
        color: Commons.Color.accent
        font.family: loginPane.panel.fontFamily
        font.pixelSize: Style.font.display
      }
    }
  }

  // 只有按下去才產生 QR。
  Rectangle {
    anchors.horizontalCenter: parent.horizontalCenter
    visible: loginPane.panel.canLogin
    width: Math.min(parent.width, Style.space(200))
    height: Math.round(Style.space(34) * loginPane.panel.fontScale)
    radius: Style.space(6)
    color: loginHover.containsMouse
      ? Qt.rgba(Commons.Color.accent.r, Commons.Color.accent.g, Commons.Color.accent.b, 0.28)
      : Qt.rgba(Commons.Color.accent.r, Commons.Color.accent.g, Commons.Color.accent.b, 0.16)

    Text {
      textFormat: Text.PlainText
      anchors.centerIn: parent
      text: loginPane.panel.tr(loginPane.panel.loginStatus === "error" ? "login.retry" : "login.line")
      color: loginPane.panel.foreground
      font.family: loginPane.panel.fontFamily
      font.pixelSize: loginPane.panel.fontBody
    }

    MouseArea {
      id: loginHover
      anchors.fill: parent
      hoverEnabled: true
      cursorShape: Qt.PointingHandCursor
      onClicked: loginPane.panel.request("login", {})
    }
  }

  // A logout that left its token in storage.json. The state is idle by
  // now and the list's 登出 is gone with it, so the reason and the way to
  // try again live here. Hidden during a QR/PIN login: the daemon
  // refuses a logout then.
  Column {
    id: logoutKeptBox
    width: parent.width
    spacing: Style.space(6)
    visible: loginPane.panel.canLogin && loginPane.panel.logoutKeptError.length > 0
    // A retry that succeeds hides the button that has the focus;
    // settleFocus() hands the keys on to the catcher.

    function announce(line) { line.Accessible.announce(line.text) }

    // A Text without a role is not in the accessibility tree at all, so
    // both lines name themselves. The line comes up after the list's 登出
    // is gone, and the retry's answer lands away from where focus is: when
    // the line shows in the open panel the reason is announced, then the
    // answer if one is up, and an answer that lands on the shown line is
    // announced on its own.
    Text {
      id: logoutKeptReasonText
      textFormat: Text.PlainText
      width: parent.width
      text: loginPane.panel.trErr(loginPane.panel.logoutKeptError)
      color: loginPane.panel.urgent
      font.family: loginPane.panel.fontFamily
      font.pixelSize: loginPane.panel.fontBody
      wrapMode: Text.Wrap

      Accessible.role: Accessible.StaticText
      Accessible.name: text
      readonly property bool shown: loginPane.panel.opened && visible
      onShownChanged: if (shown) {
        logoutKeptBox.announce(logoutKeptReasonText)
        if (loginPane.panel.logoutRetryNote.length > 0) logoutKeptBox.announce(logoutRetryNoteText)
      }
    }

    // The answer to the last retry when it did not succeed. Its own line,
    // so the reason above stays true. Every send clears it first, so the
    // same answer twice is still a change.
    Text {
      id: logoutRetryNoteText
      textFormat: Text.PlainText
      width: parent.width
      visible: loginPane.panel.logoutRetryNote.length > 0
      text: loginPane.panel.logoutRetryNote
      color: loginPane.panel.urgent
      font.family: loginPane.panel.fontFamily
      font.pixelSize: loginPane.panel.fontBody
      wrapMode: Text.Wrap

      Accessible.role: Accessible.StaticText
      Accessible.name: text
      onTextChanged: if (loginPane.panel.logoutRetryNote.length > 0 && logoutKeptReasonText.shown) logoutKeptBox.announce(logoutRetryNoteText)
    }

    Row {
      spacing: Style.space(12)

      // Same controls as the list's 登出: hover and focus turn it to the
      // accent, Enter/Space press it, Esc hands focus back. While the
      // retry is in flight the label says so; a click then does nothing.
      Text {
        id: logoutRetryLabel
        textFormat: Text.PlainText
        text: loginPane.panel.logoutRetryPending ? loginPane.panel.tr("logout.againBusy") : loginPane.panel.tr("logout.again")
        color: (logoutRetryHover.containsMouse || logoutRetryLabel.activeFocus)
          ? Commons.Color.accent : loginPane.panel.dim
        font.family: loginPane.panel.fontFamily
        font.pixelSize: loginPane.panel.fontBody

        Accessible.role: Accessible.Button
        Accessible.name: text
        Accessible.onPressAction: loginPane.panel.requestLogout()
        Keys.onReturnPressed: loginPane.panel.requestLogout()
        Keys.onEnterPressed: loginPane.panel.requestLogout()
        Keys.onSpacePressed: loginPane.panel.requestLogout()
        Keys.onEscapePressed: loginPane.returnFocusRequested()

        Rectangle {
          z: -1
          anchors.fill: parent
          anchors.margins: -Style.space(3)
          visible: logoutRetryLabel.activeFocus
          radius: Style.space(3)
          color: "transparent"
          border.width: 1
          border.color: Commons.Color.accent
        }

        MouseArea {
          id: logoutRetryHover
          anchors.fill: parent
          anchors.margins: -Style.space(4)
          hoverEnabled: true
          cursorShape: Qt.PointingHandCursor
          onClicked: loginPane.panel.requestLogout()
        }
      }

      Text {
        id: logoutDismissLabel
        textFormat: Text.PlainText
        text: loginPane.panel.tr("logout.dismiss")
        // Dim and no hand while a retry is in flight: Close waits for it.
        // Disabled too, so assistive tech reads it as unavailable.
        enabled: !loginPane.panel.logoutRetryPending
        color: logoutDismissHover.containsMouse && !loginPane.panel.logoutRetryPending
          ? Commons.Color.accent : loginPane.panel.dim
        font.family: loginPane.panel.fontFamily
        font.pixelSize: loginPane.panel.fontBody

        Accessible.role: Accessible.Button
        Accessible.name: loginPane.panel.tr("logout.dismiss")
        Accessible.onPressAction: loginPane.panel.dismissLogoutKept()

        MouseArea {
          id: logoutDismissHover
          anchors.fill: parent
          anchors.margins: -Style.space(4)
          hoverEnabled: true
          cursorShape: loginPane.panel.logoutRetryPending ? Qt.ArrowCursor : Qt.PointingHandCursor
          onClicked: loginPane.panel.dismissLogoutKept()
        }
      }
    }
  }

  Image {
    id: qrImage
    anchors.horizontalCenter: parent.horizontalCenter
    visible: loginPane.panel.loginStatus === "qr" && status === Image.Ready
    source: loginPane.panel.qrSource
    cache: false
    asynchronous: true
    fillMode: Image.PreserveAspectFit
    width: Math.min(parent.width, Style.space(260))
    height: width
  }

  Text {
    textFormat: Text.PlainText
    anchors.horizontalCenter: parent.horizontalCenter
    visible: loginPane.panel.loginStatus === "pin"
    text: loginPane.panel.loginInfo ? String(loginPane.panel.loginInfo.pin || "") : ""
    color: loginPane.panel.foreground
    font.family: loginPane.panel.fontFamily
    font.pixelSize: Style.font.display
  }

  Text {
    textFormat: Text.PlainText
    width: parent.width
    visible: loginPane.panel.loginStatus === "qr"
    text: loginPane.panel.tr("login.qr.note")
    color: loginPane.panel.dim
    font.family: loginPane.panel.fontFamily
    font.pixelSize: loginPane.panel.fontBody
    wrapMode: Text.Wrap
  }

  // 未登入本機時也可以直接填入遠端 Tailscale Host 連結，改以純代理連遠端 daemon。
  Column {
    width: parent.width
    spacing: Style.space(6)
    visible: loginPane.panel.loginStatus !== "qr" && loginPane.panel.loginStatus !== "pin"

    Text {
      textFormat: Text.PlainText
      width: parent.width
      text: loginPane.panel.tr("remote.loginHint")
      color: loginPane.panel.dim
      font.family: loginPane.panel.fontFamily
      font.pixelSize: loginPane.panel.fontBody
      wrapMode: Text.Wrap
    }

    Row {
      width: parent.width
      spacing: Style.space(6)

      TextField {
        id: loginRemoteField
        width: Math.max(Style.space(120), parent.width - loginRemoteBtn.width - Style.space(6))
        text: loginPane.panel.activeRemoteUrl
        placeholderText: loginPane.panel.tr("remote.placeholder")
        foreground: loginPane.panel.foreground
        accent: Commons.Color.accent
        font.family: loginPane.panel.fontFamily
        font.pixelSize: loginPane.panel.fontBody
        onAccepted: loginPane.panel.applyRemoteHost(text)
        Keys.onEscapePressed: loginPane.returnFocusRequested()
      }

      Rectangle {
        id: loginRemoteBtn
        width: Math.max(Style.space(56), loginRemoteBtnLabel.implicitWidth + Style.space(16))
        height: loginRemoteField.height
        radius: Style.space(6)
        color: loginRemoteHover.containsMouse
          ? Qt.rgba(Commons.Color.accent.r, Commons.Color.accent.g, Commons.Color.accent.b, 0.28)
          : Qt.rgba(Commons.Color.accent.r, Commons.Color.accent.g, Commons.Color.accent.b, 0.16)

        Text {
          id: loginRemoteBtnLabel
          textFormat: Text.PlainText
          anchors.centerIn: parent
          text: loginPane.panel.tr("remote.apply")
          color: loginPane.panel.foreground
          font.family: loginPane.panel.fontFamily
          font.pixelSize: loginPane.panel.fontBody
        }

        MouseArea {
          id: loginRemoteHover
          anchors.fill: parent
          hoverEnabled: true
          cursorShape: Qt.PointingHandCursor
          onClicked: loginPane.panel.applyRemoteHost(loginRemoteField.text)
        }
      }
    }
  }
}

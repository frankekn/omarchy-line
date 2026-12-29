// Chat-list category sections (issue #82) and the 「官方帳號」 section (#84).
// Panel.qml groups the chat list with a
// ListView `section` keyed on a `section` field that PanelKit.chatRows stamps on
// the rows that are in one of state.categories, and the same key on the rest
// (PanelKit.LOOSE_SECTION, drawn as 「未分類」) once any category header or the
// official-accounts header is drawn; uncategorised `official` rows get
// PanelKit.OFFICIAL_SECTION (drawn as 「官方帳號」), after 未分類. With none drawn
// no row carries a key and no header shows. Both halves
// are Qt behaviour the node harness cannot see, so this drives the real PanelKit
// function into the panel's stable row model and a real ListView (FullString
// criteria, a section delegate with `required property string section`).
//
//   QT_QPA_PLATFORM=offscreen qmltestrunner -input tst_category_sections.qml
import QtQuick 2.15
import QtTest 1.15
import "../../../qml" as Line
import "../../../PanelKit.js" as PanelKit

Item {
  id: harness
  width: 300; height: 600
  visible: true

  readonly property var baseChats: [
    { mid: "cwork1", name: "A", unread: 0, category: "工作" },
    { mid: "ufree", name: "B", unread: 3 },
    { mid: "cfam", name: "C", unread: 0, category: "家人" },
    { mid: "cwork2", name: "D", unread: 4, category: "工作" },
    { mid: "cstale", name: "E", unread: 0, category: "已刪除" }
  ]
  property var chats: baseChats
  // A categorised official chat stays in its category; the other is in 官方帳號.
  readonly property var officialChats: [
    { mid: "uoff1", name: "F", unread: 0, official: true },
    { mid: "uoff2", name: "G", unread: 0, official: true, category: "家人" }
  ]
  // 空的 has no row, so it must get no header at all.
  property var names: ["工作", "空的", "家人"]
  // Wired like Panel.qml: the open official chat keeps its place once read.
  property string active: ""
  property string raised: ""
  onChatsChanged: harness.updateRaised()
  onActiveChanged: harness.updateRaised()
  function updateRaised() { harness.raised = PanelKit.nextRaised(harness.chats, harness.active, harness.raised) }
  readonly property var rows: PanelKit.chatRows(chats, "", true, names, raised)

  property int headerHeight: 26
  property int rowHeight: 44
  property int gap: 8

  Line.RowModel {
    id: rowModel
    rows: harness.rows
    keyField: "mid"
    sectionField: "section"
  }

  ListView {
    id: list
    width: parent.width
    height: 600
    spacing: harness.gap
    cacheBuffer: 2000
    model: rowModel
    section.property: "sectionKey"
    section.criteria: ViewSection.FullString
    section.delegate: Item {
      required property string section
      width: list.width
      height: section.length > 0 ? harness.headerHeight : 0
      visible: section.length > 0
    }
    delegate: Rectangle {
      required property string rowKey
      required property int index
      width: list.width
      height: harness.rowHeight
    }
  }

  TestCase {
    name: "categorySections"
    when: windowShown

    function sections() {
      var got = []
      for (var i = 0; i < list.count; i++) got.push(String(list.itemAtIndex(i).ListView.section))
      return got.join("|")
    }

    function init() {
      harness.names = ["工作", "空的", "家人"]
      harness.chats = harness.baseChats
      harness.active = ""
      harness.raised = ""
      list.height = 600
      waitForRendering(list)
    }

    function test_rows_are_in_section_order() {
      var mids = []
      for (var i = 0; i < harness.rows.length; i++) mids.push(harness.rows[i].mid)
      compare(mids.join(), "cwork2,cwork1,cfam,ufree,cstale")
    }

    function test_each_row_reads_its_section() {
      // The uncategorised tail reads the LOOSE key, so it has a header of its own.
      compare(sections(), ["工作", "工作", "家人", PanelKit.LOOSE_SECTION, PanelKit.LOOSE_SECTION].join("|"))
    }

    function test_height_counts_three_headers_only() {
      // 5 rows, 4 gaps, three drawn headers (工作, 家人, 未分類); the empty 空的 adds none.
      compare(list.contentHeight, 5 * harness.rowHeight + 4 * harness.gap + 3 * harness.headerHeight)
    }

    function test_no_categories_means_no_headers() {
      harness.names = []
      waitForRendering(list)
      compare(sections(), "||||")
      compare(list.contentHeight, 5 * harness.rowHeight + 4 * harness.gap)
    }

    function test_unused_categories_mean_no_headers() {
      // Names with no row in them draw nothing, and so must not draw 未分類 either.
      harness.names = ["空的"]
      waitForRendering(list)
      compare(sections(), "||||")
      compare(list.contentHeight, 5 * harness.rowHeight + 4 * harness.gap)
    }

    function test_contain_scrolls_to_the_row_past_a_header() {
      // Selection moves by row number; with headers in between the view, not
      // "index * row height", has to say where a row is.
      list.height = 100
      waitForRendering(list)
      list.positionViewAtIndex(4, ListView.Contain)
      var item = list.itemAtIndex(4)
      verify(item !== null, "last row is realised")
      verify(item.y >= list.contentY - 0.5, "its top is inside the view")
      verify(item.y + item.height <= list.contentY + list.height + 0.5, "its bottom is inside the view")
      list.positionViewAtIndex(0, ListView.Contain)
      verify(list.contentY <= list.originY + harness.headerHeight, "and 0 brings the first row back")
    }

    function test_official_section_follows_uncategorised() {
      harness.chats = harness.baseChats.concat(harness.officialChats)
      waitForRendering(list)
      var mids = []
      for (var i = 0; i < harness.rows.length; i++) mids.push(harness.rows[i].mid)
      compare(mids.join(), "cwork2,cwork1,cfam,uoff2,ufree,cstale,uoff1")
      compare(sections(), ["工作", "工作", "家人", "家人", PanelKit.LOOSE_SECTION,
                           PanelKit.LOOSE_SECTION, PanelKit.OFFICIAL_SECTION].join("|"))
      // 7 rows, 6 gaps, four headers: 工作, 家人, 未分類, 官方帳號.
      compare(list.contentHeight, 7 * harness.rowHeight + 6 * harness.gap + 4 * harness.headerHeight)
    }

    function test_open_official_chat_keeps_its_place_when_read() {
      function shown() { return harness.rows.map(function(c) { return c.mid }).join() }
      var other = { mid: "uoff1", name: "F", unread: 0, official: true }
      harness.names = []
      harness.chats = [other, { mid: "ufree", name: "B", unread: 0 },
                       { mid: "unew", name: "N", unread: 2, official: true }]
      waitForRendering(list)
      compare(shown(), "unew,ufree,uoff1")
      harness.active = "unew"
      harness.chats = [other, { mid: "ufree", name: "B", unread: 0 },
                       { mid: "unew", name: "N", unread: 0, official: true }]
      waitForRendering(list)
      compare(shown(), "ufree,unew,uoff1")
      compare(sections(), "||" + PanelKit.OFFICIAL_SECTION)
      harness.active = "ufree"
      waitForRendering(list)
      compare(shown(), "ufree,uoff1,unew")
      compare(sections(), ["", PanelKit.OFFICIAL_SECTION, PanelKit.OFFICIAL_SECTION].join("|"))
    }

    function test_official_alone_draws_only_its_own_header() {
      // No category at all: the other chats come first and need no header.
      harness.names = []
      harness.chats = harness.baseChats.concat([harness.officialChats[0]])
      waitForRendering(list)
      compare(sections(), "|||||" + PanelKit.OFFICIAL_SECTION)
      compare(list.contentHeight, 6 * harness.rowHeight + 5 * harness.gap + harness.headerHeight)
    }
  }
}

// Chat-list category sections (issue #82). Panel.qml groups the chat list with a
// ListView `section` keyed on a `section` field that PanelKit.chatRows stamps on
// the rows that are in one of state.categories, and the same key on the rest
// (PanelKit.LOOSE_SECTION, drawn as 「未分類」) once any category header is
// drawn; with none drawn no row carries a key and no header shows. Both halves
// are Qt behaviour the node harness cannot see, so this drives the real PanelKit
// function into a real ListView shaped like the panel's (JS-array model, FullString
// criteria, a section delegate with `required property string section`).
//
//   QT_QPA_PLATFORM=offscreen qmltestrunner -input tst_category_sections.qml
import QtQuick 2.15
import QtTest 1.15
import "../../../PanelKit.js" as PanelKit

Item {
  id: harness
  width: 300; height: 600
  visible: true

  readonly property var chats: [
    { mid: "cwork1", name: "A", unread: 0, category: "工作" },
    { mid: "ufree", name: "B", unread: 3 },
    { mid: "cfam", name: "C", unread: 0, category: "家人" },
    { mid: "cwork2", name: "D", unread: 4, category: "工作" },
    { mid: "cstale", name: "E", unread: 0, category: "已刪除" }
  ]
  // 空的 has no row, so it must get no header at all.
  property var names: ["工作", "空的", "家人"]
  readonly property var rows: PanelKit.chatRows(chats, "", true, names)

  property int headerHeight: 26
  property int rowHeight: 44
  property int gap: 8

  ListView {
    id: list
    width: parent.width
    height: 600
    spacing: harness.gap
    cacheBuffer: 2000
    model: harness.rows
    section.property: "section"
    section.criteria: ViewSection.FullString
    section.delegate: Item {
      required property string section
      width: list.width
      height: section.length > 0 ? harness.headerHeight : 0
      visible: section.length > 0
    }
    delegate: Rectangle {
      required property var modelData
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
  }
}

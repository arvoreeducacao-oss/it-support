package main

import (
	"context"
	"fmt"
	"os"
	"time"

	"github.com/godbus/dbus/v5"
	"github.com/godbus/dbus/v5/prop"

	"github.com/arvoreeducacao-oss/it-support/guard/internal/brand"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/texts"
)

const (
	itemPath      = dbus.ObjectPath("/StatusNotifierItem")
	menuPath      = dbus.ObjectPath("/MenuBar")
	itemInterface = "org.kde.StatusNotifierItem"
	menuInterface = "com.canonical.dbusmenu"
	watcherName   = "org.kde.StatusNotifierWatcher"
	watcherPath   = dbus.ObjectPath("/StatusNotifierWatcher")
	endRow        = int32(100)
	iconName      = "changes-allow-symbolic"
	reopenAfter   = time.Second
)

type toolTip struct {
	Icon   string
	Pixmap []struct {
		Width, Height int32
		Data          []byte
	}
	Title string
	Text  string
}

type item struct{}

func (item) Activate(int32, int32) *dbus.Error {
	return dbus.NewError("org.freedesktop.DBus.Error.NotSupported", nil)
}

func (item) SecondaryActivate(int32, int32) *dbus.Error { return nil }
func (item) ContextMenu(int32, int32) *dbus.Error       { return nil }
func (item) Scroll(int32, string) *dbus.Error           { return nil }

type menuNode struct {
	ID         int32
	Properties map[string]dbus.Variant
	Children   []dbus.Variant
}

type menu struct {
	rows  []menuNode
	onEnd func()
}

func label(text string, enabled bool) map[string]dbus.Variant {
	return map[string]dbus.Variant{"label": dbus.MakeVariant(text), "enabled": dbus.MakeVariant(enabled), "visible": dbus.MakeVariant(true)}
}

func menuRows(state message) []menuNode {
	until := time.Unix(state.Until, 0).Format("15:04")
	rows := []menuNode{
		{ID: 1, Properties: label(texts.MenuHeader, false)},
		{ID: 2, Properties: label(texts.MenuDetail(state.OperatorEmail, state.Kind, state.Asker, until), false)},
	}
	if texts.WaylandBlocksScreen(state.Kind, state.Display) {
		rows = append(rows, menuNode{ID: 3, Properties: label(texts.WaylandMenu, false)})
	}
	return append(rows,
		menuNode{ID: 4, Properties: map[string]dbus.Variant{"type": dbus.MakeVariant("separator")}},
		menuNode{ID: endRow, Properties: label(texts.EndNow, true)},
	)
}

func (m *menu) GetLayout(parent, depth int32, names []string) (uint32, menuNode, *dbus.Error) {
	root := menuNode{ID: 0, Properties: map[string]dbus.Variant{"children-display": dbus.MakeVariant("submenu")}}
	if parent == 0 {
		for _, row := range m.rows {
			root.Children = append(root.Children, dbus.MakeVariant(row))
		}
	}
	return 1, root, nil
}

func (m *menu) GetGroupProperties(ids []int32, names []string) ([]struct {
	ID         int32
	Properties map[string]dbus.Variant
}, *dbus.Error) {
	type row = struct {
		ID         int32
		Properties map[string]dbus.Variant
	}
	var out []row
	for _, node := range m.rows {
		for _, id := range ids {
			if id == node.ID {
				out = append(out, row{ID: node.ID, Properties: node.Properties})
			}
		}
	}
	return out, nil
}

func (m *menu) GetProperty(id int32, name string) (dbus.Variant, *dbus.Error) {
	for _, node := range m.rows {
		if value, found := node.Properties[name]; found && node.ID == id {
			return value, nil
		}
	}
	return dbus.MakeVariant(""), nil
}

func (m *menu) Event(id int32, event string, data dbus.Variant, timestamp uint32) *dbus.Error {
	if id == endRow && event == "clicked" {
		m.onEnd()
	}
	return nil
}

func (m *menu) EventGroup(events []struct {
	ID        int32
	Event     string
	Data      dbus.Variant
	Timestamp uint32
}) ([]int32, *dbus.Error) {
	for _, event := range events {
		m.Event(event.ID, event.Event, event.Data, event.Timestamp)
	}
	return nil, nil
}

func (m *menu) AboutToShow(id int32) (bool, *dbus.Error) {
	return false, nil
}

func (m *menu) AboutToShowGroup(ids []int32) ([]int32, []int32, *dbus.Error) {
	return nil, nil, nil
}

type tray struct {
	conn *dbus.Conn
}

func (t *tray) Close() {
	t.conn.Close()
}

func constant(value any) *prop.Prop {
	return &prop.Prop{Value: value, Writable: false, Emit: prop.EmitFalse}
}

func registerTray(state message, onEnd func()) (*tray, error) {
	conn, err := dbus.SessionBusPrivate()
	if err != nil {
		return nil, err
	}
	if err := conn.Auth(nil); err != nil {
		conn.Close()
		return nil, err
	}
	if err := conn.Hello(); err != nil {
		conn.Close()
		return nil, err
	}
	until := time.Unix(state.Until, 0).Format("15:04")
	tip := texts.TrayTip(until)
	if err := conn.Export(item{}, itemPath, itemInterface); err != nil {
		conn.Close()
		return nil, err
	}
	if err := conn.Export(&menu{rows: menuRows(state), onEnd: onEnd}, menuPath, menuInterface); err != nil {
		conn.Close()
		return nil, err
	}
	if _, err := prop.Export(conn, itemPath, prop.Map{itemInterface: {
		"Category":           constant("SystemServices"),
		"Id":                 constant(brand.Slug()),
		"Title":              constant(tip),
		"Status":             constant("Active"),
		"WindowId":           constant(int32(0)),
		"IconName":           constant(iconName),
		"IconThemePath":      constant(""),
		"OverlayIconName":    constant(""),
		"AttentionIconName":  constant(""),
		"ItemIsMenu":         constant(true),
		"Menu":               constant(menuPath),
		"ToolTip":            constant(toolTip{Icon: iconName, Title: tip}),
		"XAyatanaLabel":      constant(until),
		"XAyatanaLabelGuide": constant("00:00"),
	}}); err != nil {
		conn.Close()
		return nil, err
	}
	if _, err := prop.Export(conn, menuPath, prop.Map{menuInterface: {
		"Version":       constant(uint32(3)),
		"TextDirection": constant("ltr"),
		"Status":        constant("normal"),
		"IconThemePath": constant([]string{}),
	}}); err != nil {
		conn.Close()
		return nil, err
	}
	name := fmt.Sprintf("org.kde.StatusNotifierItem-%d-1", os.Getpid())
	if _, err := conn.RequestName(name, dbus.NameFlagDoNotQueue); err != nil {
		conn.Close()
		return nil, err
	}
	if call := conn.Object(watcherName, watcherPath).Call(watcherName+".RegisterStatusNotifierItem", 0, name); call.Err != nil {
		conn.Close()
		return nil, call.Err
	}
	return &tray{conn: conn}, nil
}

type stayingWindow struct {
	cancel context.CancelFunc
}

func (w *stayingWindow) Close() {
	w.cancel()
}

func windowLines(state message) []block {
	until := time.Unix(state.Until, 0).Format("15:04")
	lines := []block{{text: texts.MenuHeader, strong: true}, {text: texts.MenuDetail(state.OperatorEmail, state.Kind, state.Asker, until)}}
	if texts.WaylandBlocksScreen(state.Kind, state.Display) {
		lines = append(lines, block{text: texts.WaylandMenu, small: true})
	}
	return lines
}

func windowCommand(lines []block) []string {
	return []string{"zenity", "--info", "--title=" + texts.AppName, "--width=" + dialogWidth, "--icon=" + iconName, "--ok-label=" + texts.EndNow, "--text=" + pangoMarkup(lines)}
}

func staysOpenOnce(ctx context.Context, s surface, lines []block) bool {
	if s.tool == "zenity" {
		return s.command(ctx, windowCommand(lines)).Run() == nil
	}
	if s.terminal == nil {
		return false
	}
	reply, err := inTerminal(ctx, s, terminalRequest{Kind: kindStay, Lines: plainLines(lines)})
	return err == nil && reply.Answer == "end"
}

func showWindow(state message, onEnd func()) closer {
	ctx, cancel := context.WithDeadline(context.Background(), time.Unix(state.Until, 0))
	go func() {
		for ctx.Err() == nil {
			if staysOpenOnce(ctx, currentSurface(), windowLines(state)) && ctx.Err() == nil {
				onEnd()
				return
			}
			time.Sleep(reopenAfter)
		}
	}()
	return &stayingWindow{cancel: cancel}
}

func showIndicator(state message, onEnd func()) closer {
	shown, err := registerTray(state, onEnd)
	if err == nil {
		return shown
	}
	return showWindow(state, onEnd)
}

package main

import (
	"fmt"
	"io"
	"reflect"
	"strings"

	"github.com/arvoreeducacao-oss/it-support/guard/internal/brand"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/config"
)

func printIdentity(out io.Writer, system string) error {
	layouts := map[string]func() config.Layout{"mac": config.MacLayout, "windows": config.WindowsLayout, "linux": config.LinuxLayout}
	layout, known := layouts[system]
	if !known {
		return fmt.Errorf("identity takes mac, windows or linux, not %q", system)
	}
	fmt.Fprintf(out, "Name=%s\nProduct=%s\nCompany=%s\n", brand.Name, brand.Product, brand.Company)
	fields := reflect.ValueOf(layout())
	for index := range fields.NumField() {
		if value := fields.Field(index).String(); value != "" {
			fmt.Fprintf(out, "%s=%s\n", fields.Type().Field(index).Name, value)
		}
	}
	switch system {
	case "windows":
		fmt.Fprintf(out, "ApprovalKeyName=%s\nAgentNames=%s\n", brand.ApprovalKeyName(), strings.Join(brand.WindowsAgentNames(), ","))
	case "linux":
		fmt.Fprintf(out, "PolkitAction=%s\n", brand.PolkitAction())
	}
	return nil
}

package main

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"image"
	"image/png"
	"os"
)

var sizes = []int{16, 20, 24, 32, 40, 48, 64, 256}

func shrink(source image.Image, size int) *image.NRGBA {
	bounds := source.Bounds()
	out := image.NewNRGBA(image.Rect(0, 0, size, size))
	scaleX := float64(bounds.Dx()) / float64(size)
	scaleY := float64(bounds.Dy()) / float64(size)
	for y := 0; y < size; y++ {
		for x := 0; x < size; x++ {
			var red, green, blue, alpha, count float64
			for sy := int(float64(y) * scaleY); sy < int(float64(y+1)*scaleY); sy++ {
				for sx := int(float64(x) * scaleX); sx < int(float64(x+1)*scaleX); sx++ {
					r, g, b, a := source.At(bounds.Min.X+sx, bounds.Min.Y+sy).RGBA()
					red += float64(r)
					green += float64(g)
					blue += float64(b)
					alpha += float64(a)
					count++
				}
			}
			offset := out.PixOffset(x, y)
			if alpha == 0 {
				continue
			}
			out.Pix[offset] = uint8(red / alpha * 255)
			out.Pix[offset+1] = uint8(green / alpha * 255)
			out.Pix[offset+2] = uint8(blue / alpha * 255)
			out.Pix[offset+3] = uint8(alpha / count / 257)
		}
	}
	return out
}

func bitmap(picture *image.NRGBA) []byte {
	size := picture.Rect.Dx()
	var out bytes.Buffer
	binary.Write(&out, binary.LittleEndian, struct {
		Size, Width, Height         int32
		Planes, BitCount            uint16
		Compression, ImageSize      uint32
		XPerMeter, YPerMeter        int32
		ColorsUsed, ColorsImportant uint32
	}{40, int32(size), int32(size * 2), 1, 32, 0, 0, 0, 0, 0, 0})
	for y := size - 1; y >= 0; y-- {
		for x := 0; x < size; x++ {
			offset := picture.PixOffset(x, y)
			out.Write([]byte{picture.Pix[offset+2], picture.Pix[offset+1], picture.Pix[offset], picture.Pix[offset+3]})
		}
	}
	maskRow := ((size + 31) / 32) * 4
	out.Write(make([]byte, maskRow*size))
	return out.Bytes()
}

func main() {
	if len(os.Args) != 3 {
		fmt.Fprintln(os.Stderr, "usage: winicon <source.png> <target.ico>")
		os.Exit(2)
	}
	file, err := os.Open(os.Args[1])
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	source, err := png.Decode(file)
	file.Close()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	images := make([][]byte, len(sizes))
	for index, size := range sizes {
		picture := shrink(source, size)
		if size == 256 {
			var encoded bytes.Buffer
			png.Encode(&encoded, picture)
			images[index] = encoded.Bytes()
			continue
		}
		images[index] = bitmap(picture)
	}
	var out bytes.Buffer
	binary.Write(&out, binary.LittleEndian, [3]uint16{0, 1, uint16(len(sizes))})
	offset := 6 + 16*len(sizes)
	for index, size := range sizes {
		dimension := uint8(size)
		if size == 256 {
			dimension = 0
		}
		out.Write([]byte{dimension, dimension, 0, 0})
		binary.Write(&out, binary.LittleEndian, [2]uint16{1, 32})
		binary.Write(&out, binary.LittleEndian, [2]uint32{uint32(len(images[index])), uint32(offset)})
		offset += len(images[index])
	}
	for _, data := range images {
		out.Write(data)
	}
	if err := os.WriteFile(os.Args[2], out.Bytes(), 0o644); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

// YouYakuTube ロゴの外側にある白背景だけを透明化する補助ツール。
//
// 単純なクロマキーでは、外側の白と内部の白い「要」を区別できない。
// このロゴの赤い外形は各水平行で一つの連続区間になるため、行ごとに
// 最初と最後の赤画素を検出し、その間をロゴ本体として保持する。

import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

guard CommandLine.arguments.count == 3 else {
    fputs("usage: swift tools/remove-logo-background.swift INPUT.png OUTPUT.png\n", stderr)
    exit(2)
}

let inputURL = URL(fileURLWithPath: CommandLine.arguments[1])
let outputURL = URL(fileURLWithPath: CommandLine.arguments[2])

guard let source = CGImageSourceCreateWithURL(inputURL as CFURL, nil),
      let inputImage = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
    fputs("入力PNGを読み込めません。\n", stderr)
    exit(1)
}

let width = inputImage.width
let height = inputImage.height
let bytesPerRow = width * 4
var sourcePixels = [UInt8](repeating: 0, count: height * bytesPerRow)
let colorSpace = CGColorSpaceCreateDeviceRGB()
let bitmapInfo = CGBitmapInfo.byteOrder32Big.rawValue |
    CGImageAlphaInfo.premultipliedLast.rawValue

guard let sourceContext = CGContext(
    data: &sourcePixels,
    width: width,
    height: height,
    bitsPerComponent: 8,
    bytesPerRow: bytesPerRow,
    space: colorSpace,
    bitmapInfo: bitmapInfo
) else {
    fputs("画像バッファを作成できません。\n", stderr)
    exit(1)
}

sourceContext.interpolationQuality = .none
sourceContext.draw(inputImage, in: CGRect(x: 0, y: 0, width: width, height: height))

// 白背景との境界にあるごく薄いピンクまで残すと、暗色背景で白い輪郭に見える。
// 赤成分が十分優勢な位置まで一画素ほど内側へ寄せ、縮小時の補間に任せる。
func isRedShapePixel(_ offset: Int) -> Bool {
    let red = Int(sourcePixels[offset])
    let green = Int(sourcePixels[offset + 1])
    let blue = Int(sourcePixels[offset + 2])
    return red > 80 && red - max(green, blue) > 24
}

var rowBounds = [(left: Int, right: Int)?](repeating: nil, count: height)
var minX = width
var maxX = -1
var minY = height
var maxY = -1

for y in 0..<height {
    var left: Int?
    var right: Int?
    for x in 0..<width {
        let offset = y * bytesPerRow + x * 4
        guard isRedShapePixel(offset) else { continue }
        if left == nil { left = x }
        right = x
    }
    if let left, let right {
        rowBounds[y] = (left, right)
        minX = min(minX, left)
        maxX = max(maxX, right)
        minY = min(minY, y)
        maxY = max(maxY, y)
    }
}

guard maxX >= minX, maxY >= minY else {
    fputs("赤いロゴ外形を検出できません。\n", stderr)
    exit(1)
}

// 小さな透明余白を残し、縮小時に端のアンチエイリアスが切れないようにする。
let padding = 4
let cropMinX = max(0, minX - padding)
let cropMaxX = min(width - 1, maxX + padding)
let cropMinY = max(0, minY - padding)
let cropMaxY = min(height - 1, maxY + padding)
let outputWidth = cropMaxX - cropMinX + 1
let outputHeight = cropMaxY - cropMinY + 1
let outputBytesPerRow = outputWidth * 4
var outputPixels = [UInt8](repeating: 0, count: outputHeight * outputBytesPerRow)

for outputY in 0..<outputHeight {
    let sourceY = cropMinY + outputY
    guard let bounds = rowBounds[sourceY] else { continue }
    for outputX in 0..<outputWidth {
        let sourceX = cropMinX + outputX
        guard sourceX >= bounds.left, sourceX <= bounds.right else { continue }
        let sourceOffset = sourceY * bytesPerRow + sourceX * 4
        let outputOffset = outputY * outputBytesPerRow + outputX * 4
        outputPixels[outputOffset] = sourcePixels[sourceOffset]
        outputPixels[outputOffset + 1] = sourcePixels[sourceOffset + 1]
        outputPixels[outputOffset + 2] = sourcePixels[sourceOffset + 2]
        outputPixels[outputOffset + 3] = 255
    }
}

guard let outputContext = CGContext(
    data: &outputPixels,
    width: outputWidth,
    height: outputHeight,
    bitsPerComponent: 8,
    bytesPerRow: outputBytesPerRow,
    space: colorSpace,
    bitmapInfo: bitmapInfo
), let outputImage = outputContext.makeImage(),
      let destination = CGImageDestinationCreateWithURL(
        outputURL as CFURL,
        UTType.png.identifier as CFString,
        1,
        nil
      ) else {
    fputs("出力PNGを作成できません。\n", stderr)
    exit(1)
}

CGImageDestinationAddImage(destination, outputImage, nil)
guard CGImageDestinationFinalize(destination) else {
    fputs("出力PNGを保存できません。\n", stderr)
    exit(1)
}

print("transparent logo: \(outputWidth)x\(outputHeight) -> \(outputURL.path)")

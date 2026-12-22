// Rasterize the two arcs and cyan bridge of apps/web/public/link.svg at each icon size.
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

let rgb = CGColorSpace(name: CGColorSpace.sRGB)!
func color(_ hex: Int, _ alpha: CGFloat = 1) -> CGColor {
    let components = [16, 8, 0].map { CGFloat((hex >> $0) & 255) / 255 } + [alpha]
    return CGColor(colorSpace: rgb, components: components)!
}

func render(_ pixels: Int, to file: URL) throws {
    let c = CGContext(data: nil, width: pixels, height: pixels, bitsPerComponent: 8,
                      bytesPerRow: 0, space: rgb, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    let scale = CGFloat(pixels) / 1024
    c.scaleBy(x: scale, y: scale)
    c.setAllowsAntialiasing(true)
    let bounds = CGRect(x: 100, y: 100, width: 824, height: 824)
    let base = CGPath(roundedRect: bounds, cornerWidth: 188, cornerHeight: 188, transform: nil)
    c.saveGState()
    c.setShadow(offset: CGSize(width: 0, height: -13 * scale), blur: 32 * scale,
                color: color(0x091839, 0.26))
    c.addPath(base)
    c.setFillColor(color(0x153CAC))
    c.fillPath()
    c.restoreGState()

    func gradient(_ colors: [CGColor], from: CGPoint, to: CGPoint) {
        let fill = CGGradient(colorsSpace: rgb, colors: colors as CFArray, locations: nil)!
        c.drawLinearGradient(fill, start: from, end: to,
                             options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
    }

    c.addPath(base)
    c.clip()
    // Diffuse sky reflection, deep cobalt lower edge and a fine continuous rim.
    gradient([color(0x539DFF), color(0x2558E6), color(0x1433B4)],
             from: CGPoint(x: 384, y: 924), to: CGPoint(x: 640, y: 100))
    if pixels >= 64 {
        c.saveGState()
        let rim = CGPath(roundedRect: bounds.insetBy(dx: 6, dy: 6),
                         cornerWidth: 182, cornerHeight: 182, transform: nil)
        c.addPath(rim)
        c.setLineWidth(12)
        c.replacePathWithStrokedPath()
        c.clip()
        gradient([color(0xFFFFFF, 0.38), color(0xFFFFFF, 0.04), color(0x0B2280, 0.36)],
                 from: CGPoint(x: 512, y: 924), to: CGPoint(x: 512, y: 100))
        c.restoreGState()
    }

    // The SVG uses a 32-point square with y pointing down.
    c.translateBy(x: bounds.minX, y: bounds.minY)
    c.scaleBy(x: bounds.width / 32, y: bounds.height / 32)
    c.setLineCap(.round)
    c.setLineWidth(3.2)
    c.setShadow(offset: CGSize(width: 0, height: -10 * scale), blur: 18 * scale,
                color: color(0x001669, 0.5))
    c.setStrokeColor(color(0xFFFFFF))
    let arcs = CGMutablePath()
    arcs.move(to: CGPoint(x: 14, y: 22))
    arcs.addArc(center: CGPoint(x: 20.5, y: 20.5), radius: sqrt(32.0),
                startAngle: .pi * 0.75, endAngle: -.pi * 0.25, clockwise: true)
    arcs.addLine(to: CGPoint(x: 22, y: 14))
    arcs.move(to: CGPoint(x: 18, y: 10))
    arcs.addArc(center: CGPoint(x: 11.5, y: 11.5), radius: sqrt(32.0),
                startAngle: -.pi * 0.25, endAngle: .pi * 0.75, clockwise: true)
    arcs.addLine(to: CGPoint(x: 10, y: 18))
    c.addPath(arcs)
    c.strokePath()
    c.setStrokeColor(color(0xA7F3FC))
    c.move(to: CGPoint(x: 12, y: 12))
    c.addLine(to: CGPoint(x: 20, y: 20))
    c.strokePath()

    guard let image = c.makeImage(),
          let png = CGImageDestinationCreateWithURL(file as CFURL, UTType.png.identifier as CFString, 1, nil)
    else { throw CocoaError(.fileWriteUnknown) }
    CGImageDestinationAddImage(png, image, nil)
    guard CGImageDestinationFinalize(png) else { throw CocoaError(.fileWriteUnknown) }
}

let output = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
for points in [16, 32, 128, 256, 512] {
    for factor in 1...2 {
        let suffix = factor == 2 ? "@2x" : ""
        let name = "icon_\(points)x\(points)\(suffix).png"
        try render(points * factor, to: output.appendingPathComponent(name))
    }
}

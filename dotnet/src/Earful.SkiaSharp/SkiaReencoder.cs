using System.Buffers.Binary;
using System.Diagnostics.CodeAnalysis;
using System.Runtime.InteropServices;
using Microsoft.Extensions.DependencyInjection;
using SkiaSharp;

namespace Earful.SkiaSharp;

/// <summary>Output quality for the lossy formats.</summary>
public sealed class SkiaReencoderOptions
{
    /// <summary>JPEG quality, 1-100. Default 90.</summary>
    public int JpegQuality { get; set; } = 90;

    /// <summary>Lossy WebP quality, 1-100. Default 90. Lossless WebP stays lossless.</summary>
    public int WebpQuality { get; set; } = 90;
}

/// <summary>
/// Decodes each picture and encodes it again in the same format, so only the picture survives:
/// whatever hides in pixel data the structural sanitizer cannot see is not passed on to the people
/// who open it. JPEG orientation is applied to the pixels. Videos pass through unchanged.
/// <para>
/// Skia cannot encode GIF or animated WebP. Every frame of those is decoded, so a file with any
/// frame Skia cannot read is withheld, and the file is then kept as the structural sanitizer left
/// it: animation intact, but not re-encoded, so a payload hidden inside valid frame data passes
/// through. Skia reads only the first frame of an animated PNG, which becomes a still.
/// </para>
/// <para>
/// Decoding moves the decoder risk onto your server: keep SkiaSharp updated. Earful has already
/// checked the declared dimensions against the limits before this runs, and they are checked again
/// against what Skia reads before it decodes.
/// </para>
/// </summary>
[Experimental(EarfulDiagnostics.ExperimentalAttachments)]
public sealed class SkiaReencoder : IFileSanitizer
{
    private readonly SkiaReencoderOptions _options;

    /// <summary>Creates the re-encoder.</summary>
    public SkiaReencoder(SkiaReencoderOptions? options = null) => _options = options ?? new SkiaReencoderOptions();

    /// <inheritdoc />
    public string Name => "skiasharp";

    /// <inheritdoc />
    public Task<AcceptedFile> SanitizeAsync(AcceptedFile file, SanitizeContext context, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(file);
        ArgumentNullException.ThrowIfNull(context);
        if (!file.IsImage)
            return Task.FromResult(file);
        return Task.Run(() => Reencode(file, context.Limits), cancellationToken);
    }

    private AcceptedFile Reencode(AcceptedFile file, FeedbackLimits limits)
    {
        using var data = SKData.CreateCopy(file.Bytes);
        using var codec = SKCodec.Create(data) ?? throw new InvalidDataException("Skia cannot read this picture.");
        var info = codec.Info;
        if (info.Width > limits.MaxDimension || info.Height > limits.MaxDimension || (long)info.Width * info.Height > limits.MaxPixels)
            throw new InvalidDataException($"{info.Width} x {info.Height} is over the pixel limits.");

        // Every frame is decoded at the canvas size: the same total budget as the structural check.
        var frames = Math.Max(1, codec.FrameCount);
        if (frames > 1 && (double)frames * info.Width * info.Height > limits.MaxAnimationPixels)
            throw new InvalidDataException($"{frames} frames of {info.Width} x {info.Height} are over the animation pixel budget.");

        using var decoded = Decode(codec);
        var keepAsIs = file.Kind == FileKind.Gif || (file.Kind == FileKind.Webp && codec.FrameCount > 1);
        if (keepAsIs)
            return file;

        using var oriented = Orient(decoded, codec.EncodedOrigin);
        using var pixmap = oriented.PeekPixels();
        using var encoded = file.Kind switch
        {
            FileKind.Png => pixmap.Encode(SKPngEncoderOptions.Default), // new SKPngEncoderOptions() is level 0, no filters: raw pixels
            FileKind.Jpeg => pixmap.Encode(new SKJpegEncoderOptions(_options.JpegQuality, SKJpegEncoderDownsample.Downsample420, SKJpegEncoderAlphaOption.Ignore)),
            FileKind.Webp when IsLosslessWebp(file.Bytes) => pixmap.Encode(new SKWebpEncoderOptions(SKWebpEncoderCompression.Lossless, 100)),
            FileKind.Webp => pixmap.Encode(new SKWebpEncoderOptions(SKWebpEncoderCompression.Lossy, _options.WebpQuality)),
            _ => throw new InvalidOperationException($"Unexpected {file.Kind}."),
        } ?? throw new InvalidDataException("Skia could not encode the picture.");
        return file with { Bytes = encoded.ToArray() };
    }

    /// <summary>
    /// Every frame, in order; anything but a complete decode of every frame throws. Each frame is
    /// decoded on top of a frame it may build on (its RequiredFrame or later, never one disposed with
    /// "restore to previous"), so a long animation costs one decode per frame. Returns the first
    /// frame, unpremultiplied RGBA, for re-encoding stills.
    /// </summary>
    private static SKBitmap Decode(SKCodec codec)
    {
        var info = new SKImageInfo(codec.Info.Width, codec.Info.Height, SKColorType.Rgba8888, SKAlphaType.Unpremul);
        var first = new SKBitmap(info);
        try
        {
            Check(codec.GetPixels(info, first.GetPixels(), new SKCodecOptions(0)), 0);
            if (codec.FrameCount > 1)
                DecodeEveryFrame(codec, info);
            return first;
        }
        catch
        {
            first.Dispose();
            throw;
        }
    }

    private static void DecodeEveryFrame(SKCodec codec, SKImageInfo info)
    {
        var frames = codec.FrameInfo;
        using var canvas = new SKBitmap(info);
        byte[]? saved = null; // the canvas before the last "restore to previous" frame
        var savedFrame = -1;
        var current = -1; // the frame whose result is on the canvas
        for (var i = 0; i < frames.Length; i++)
        {
            var required = frames[i].RequiredFrame;
            bool Usable(int f) => f >= 0 && f >= required && f < i && frames[f].DisposalMethod != SKCodecAnimationDisposalMethod.RestorePrevious;
            int prior;
            if (required == -1)
            {
                canvas.Erase(SKColors.Transparent);
                prior = -1;
            }
            else if (Usable(current))
            {
                prior = current;
            }
            else if (saved is not null && Usable(savedFrame))
            {
                Marshal.Copy(saved, 0, canvas.GetPixels(), saved.Length);
                prior = savedFrame;
            }
            else
            {
                // Nothing usable on hand: Skia decodes the frames this one needs itself.
                canvas.Erase(SKColors.Transparent);
                prior = -1;
            }

            if (frames[i].DisposalMethod == SKCodecAnimationDisposalMethod.RestorePrevious)
            {
                saved = canvas.Bytes;
                savedFrame = prior;
            }

            Check(codec.GetPixels(info, canvas.GetPixels(), new SKCodecOptions(i, prior)), i);
            current = i;
        }
    }

    private static void Check(SKCodecResult result, int frame)
    {
        if (result != SKCodecResult.Success)
            throw new InvalidDataException($"Skia could not decode frame {frame + 1}: {result}.");
    }

    /// <summary>Applies an EXIF orientation to the pixels, so the output needs none.</summary>
    internal static SKBitmap Orient(SKBitmap source, SKEncodedOrigin origin)
    {
        int w = source.Width, h = source.Height;
        var swap = origin is SKEncodedOrigin.LeftTop or SKEncodedOrigin.RightTop or SKEncodedOrigin.RightBottom or SKEncodedOrigin.LeftBottom;
        var target = new SKBitmap(new SKImageInfo(swap ? h : w, swap ? w : h, SKColorType.Rgba8888, SKAlphaType.Unpremul));
        var src = MemoryMarshal.Cast<byte, uint>(source.GetPixelSpan());
        var dst = MemoryMarshal.Cast<byte, uint>(target.GetPixelSpan());
        var tw = target.Width;
        for (var y = 0; y < target.Height; y++)
        {
            for (var x = 0; x < tw; x++)
            {
                var (sx, sy) = origin switch
                {
                    SKEncodedOrigin.TopRight => (w - 1 - x, y),
                    SKEncodedOrigin.BottomRight => (w - 1 - x, h - 1 - y),
                    SKEncodedOrigin.BottomLeft => (x, h - 1 - y),
                    SKEncodedOrigin.LeftTop => (y, x),
                    SKEncodedOrigin.RightTop => (y, h - 1 - x),
                    SKEncodedOrigin.RightBottom => (w - 1 - y, h - 1 - x),
                    SKEncodedOrigin.LeftBottom => (w - 1 - y, x),
                    _ => (x, y),
                };
                dst[(y * tw) + x] = src[(sy * w) + sx];
            }
        }

        return target;
    }

    /// <summary>Whether a WebP holds a lossless (VP8L) picture.</summary>
    private static bool IsLosslessWebp(byte[] bytes)
    {
        var pos = 12;
        while (pos + 8 <= bytes.Length)
        {
            var type = System.Text.Encoding.ASCII.GetString(bytes, pos, 4);
            if (type == "VP8L")
                return true;
            if (type == "VP8 ")
                return false;
            long size = BinaryPrimitives.ReadUInt32LittleEndian(bytes.AsSpan(pos + 4));
            var next = pos + 8 + size + (size & 1);
            if (next > bytes.Length)
                return false;
            pos = (int)next;
        }

        return false;
    }
}

/// <summary>Registers the SkiaSharp re-encoder.</summary>
public static class SkiaEarfulBuilderExtensions
{
    /// <summary>Re-encodes every picture attachment with SkiaSharp after the structural sanitizer.</summary>
    [Experimental(EarfulDiagnostics.ExperimentalAttachments)]
    public static EarfulBuilder AddSkiaReencoder(this EarfulBuilder builder, Action<SkiaReencoderOptions>? configure = null)
    {
        ArgumentNullException.ThrowIfNull(builder);
        var options = new SkiaReencoderOptions();
        configure?.Invoke(options);
        return builder.AddFileSanitizer(_ => new SkiaReencoder(options));
    }
}

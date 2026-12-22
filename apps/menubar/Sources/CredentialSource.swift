import Foundation

// Read one provider key into this child process only. Do not evaluate shell
// syntax or source a user's environment. Check the opened descriptor, including
// file type, owner and mode, before reading any bytes.
enum CredentialSource {
    static let keys: Set<String> = [
        "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY",
        "DEEPSEEK_API_KEY", "MISTRAL_API_KEY", "GROQ_API_KEY", "XAI_API_KEY",
        "CODEX_API_KEY", "ANTHROPIC_AUTH_TOKEN",
    ]

    static func environment(for path: String, inheriting env: [String: String]) throws -> [String: String] {
        let fd = open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
        guard fd >= 0 else { throw SetupError.key }
        let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        defer { try? handle.close() }
        var meta = stat()
        guard fstat(fd, &meta) == 0, meta.st_uid == getuid(),
              (meta.st_mode & S_IFMT) == S_IFREG, [0o400, 0o600].contains(meta.st_mode & 0o7777),
              (1...8192).contains(meta.st_size),
              let data = try? handle.read(upToCount: 8193), data.count == meta.st_size,
              let source = String(data: data, encoding: .utf8)
        else { throw SetupError.key }
        var line = source
        if line.last == "\n" || line.last == "\r\n" { line.removeLast() }
        let parts = line.split(separator: "=", maxSplits: 1)
        guard parts.count == 2, !line.hasPrefix("="), keys.contains(String(parts[0])),
              parts[1].range(of: #"\A[A-Za-z0-9._~/:+-]+=*\z"#, options: .regularExpression) != nil
        else { throw SetupError.key }
        var result = env
        for key in keys { result.removeValue(forKey: key) }
        result[String(parts[0])] = String(parts[1])
        return result
    }
}

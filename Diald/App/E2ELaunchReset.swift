#if DEBUG
import Foundation
import Security

/// End-to-end UI tests launch with `-E2EResetLocalState` so each journey starts
/// like a fresh install: no saved session, offline database or preferences.
/// It only removes local state. It never signs in, skips verification or
/// changes what the server allows. Debug builds only.
enum E2ELaunchReset {
    static let argument = "-E2EResetLocalState"

    static func applyIfRequested(arguments: [String] = ProcessInfo.processInfo.arguments) {
        guard arguments.contains(argument) else { return }
        for itemClass in [kSecClassGenericPassword, kSecClassInternetPassword, kSecClassKey] {
            SecItemDelete([kSecClass: itemClass] as CFDictionary)
        }
        let files = FileManager.default
        for directory in [FileManager.SearchPathDirectory.applicationSupportDirectory, .documentDirectory, .cachesDirectory] {
            for url in files.urls(for: directory, in: .userDomainMask) {
                for item in (try? files.contentsOfDirectory(at: url, includingPropertiesForKeys: nil)) ?? [] {
                    try? files.removeItem(at: item)
                }
            }
        }
        if let bundleID = Bundle.main.bundleIdentifier {
            UserDefaults.standard.removePersistentDomain(forName: bundleID)
        }
    }
}
#endif

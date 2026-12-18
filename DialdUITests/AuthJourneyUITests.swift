import XCTest

final class AuthJourneyUITests: JourneyTestCase {
    func testAWrongPasswordIsRejectedAndTheRightOneStartsASession() throws {
        let email = try environment("E2E_AUTH_EMAIL")
        let password = try environment("E2E_AUTH_PASSWORD")
        launch(reset: true)

        signIn(email: email, password: password + "-wrong")
        XCTAssertTrue(app.buttons["Sign in"].waitForExistence(timeout: 20))
        XCTAssertFalse(todayTab.waitForExistence(timeout: 5), "A wrong password reached the signed-in app")

        replaceText(in: app.secureTextFields["Password"], with: password)
        app.buttons["Sign in"].tap()
        waitForSignedIn()
    }

    func testTheSessionSurvivesRelaunchAndSigningOutEndsIt() throws {
        let email = try environment("E2E_SESSION_EMAIL")
        let password = try environment("E2E_SESSION_PASSWORD")
        launch(reset: true)
        signIn(email: email, password: password)
        waitForSignedIn()

        app.terminate()
        launch(reset: false)
        waitForSignedIn()

        app.tabBars.buttons["Settings"].tap()
        XCTAssertTrue(app.navigationBars["Settings"].waitForExistence(timeout: 10))
        scrollTo(app.buttons["Sign out"]).tap()
        let alert = app.alerts["Sign out of Diald?"]
        XCTAssertTrue(alert.waitForExistence(timeout: 10))
        alert.buttons["Sign out"].tap()
        XCTAssertTrue(app.textFields["Email"].waitForExistence(timeout: 20), "Signing out did not return to sign-in")

        app.terminate()
        launch(reset: false)
        XCTAssertTrue(app.textFields["Email"].waitForExistence(timeout: 20))
        XCTAssertFalse(todayTab.exists, "A signed-out session was restored on relaunch")
    }
}

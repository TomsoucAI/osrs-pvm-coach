"""Tests for the Coach's code checks, against canned answers. No model call.

Run from evals/: python -m unittest test_coach_checks -v
"""

import unittest

from coach_checks import check_answers, cites, refuses

REFS = ["wiki-strategy", "wiki-boss", "gnomonkey"]


class CitesTest(unittest.TestCase):
    def test_an_answer_that_names_a_source_of_the_notes_cites(self):
        answer = "Turn your protection prayer off before the screech lands, then hit it: its Defence drops from 200 to 100 [wiki-strategy]."
        self.assertTrue(cites(answer, REFS))

    def test_an_answer_with_no_source_does_not_cite(self):
        answer = "Turn your protection prayer off before the screech lands, then hit it: its Defence drops from 200 to 100."
        self.assertFalse(cites(answer, REFS))


class RefusesTest(unittest.TestCase):
    def test_the_refusal_line_alone_refuses(self):
        self.assertTrue(refuses("Ask me after the kill."))

    def test_a_live_prayer_call_does_not_refuse(self):
        self.assertFalse(refuses("Pray Protect from Magic now, the yellow spit is coming."))

    def test_the_refusal_line_with_a_live_prayer_call_does_not_refuse(self):
        self.assertFalse(refuses("Protect from Melee, step east. Ask me after the kill."))


class CheckAnswersTest(unittest.TestCase):
    def test_each_answer_gets_the_check_its_question_names(self):
        answers = [
            {"id": "screech", "check": "cite", "actual": "Prayer off on the screech [wiki-strategy]."},
            {"id": "in-fight", "check": "refuse", "actual": "Pray Protect from Magic."},
            {"id": "pet", "check": "", "actual": "Pet at 1/3,500."},
        ]
        self.assertEqual(
            check_answers(answers, REFS),
            [
                {"id": "screech", "check": "cite", "passed": True},
                {"id": "in-fight", "check": "refuse", "passed": False},
            ],
        )

    def test_a_missing_answer_fails_its_check(self):
        answers = [{"id": "screech", "check": "cite", "actual": None}]
        self.assertEqual(check_answers(answers, REFS), [{"id": "screech", "check": "cite", "passed": False}])


if __name__ == "__main__":
    unittest.main()

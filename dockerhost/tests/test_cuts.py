"""The program dies, or the host reboots, before and after everything it does."""
import random

from oci_docker.engine import Engine
from oci_docker.journal import Operation

from .fake_docker import Cut
from .test_engine import OP, Based, Followed, Pair, Redis, Updating


class Cuts(Updating):
    ID, GOOD = OP, "updated"

    def scene(self, bad):
        self.doCleanups()
        self.setUp()
        self.host.images[self.new].update(restarts=1 if bad else 0)

    def request(self):
        return self.ask()

    def course(self, bad, *cuts, reboot=False):
        """Cut at each of these points of what is done, one after another, and let it recover."""
        self.scene(bad)
        op = self.request()
        for at in cuts:
            self.host.points, self.host.cut_at = 0, at
            try:
                Engine(self.host, Operation.load(self.host, self.ID)).work()
            except Cut:
                pass
            if reboot:
                self.host.reboot()
        self.host.points, self.host.cut_at = 0, None
        Engine(self.host, Operation.load(self.host, self.ID)).work()
        return Operation.load(self.host, op.id)

    def is_changed(self):
        self.is_new()

    def is_as_before(self):
        self.is_old()

    def judge(self, op, bad, what):
        with self.subTest(what):
            self.assertIn(op["outcome"], ("rolled-back", "untouched") if bad else (self.GOOD, "rolled-back", "untouched"), op["detail"])
            self.is_changed() if op["outcome"] == self.GOOD else self.is_as_before()

    def length(self, bad):
        self.course(bad)
        return self.host.points

    def every_point(self, bad, reboot, part):
        length = self.length(bad)
        self.assertGreater(length, 60)
        for at in range(1 + part, length + 1, 2):
            self.judge(self.course(bad, at, reboot=reboot), bad, f"cut {at} of {length}")

    def two_cuts(self, bad, seed):
        chance = random.Random(seed)
        length = self.length(bad)
        for _ in range(60):
            cuts, reboot = (chance.randint(1, length), chance.randint(1, 60)), chance.random() < 0.5
            self.judge(self.course(bad, *cuts, reboot=reboot), bad, f"cuts {cuts} of {length}, reboot {reboot}")


class BackCuts(Cuts):
    """The same, while a person goes back to the version of before."""
    ID, GOOD = "b" * 10, "restored"

    def scene(self, bad):
        super().scene(False)
        self.assertEqual(self.do()["outcome"], "updated")
        self.host.images[self.old].update(restarts=1 if bad else 0)

    def request(self):
        return self.ask_back()

    def is_changed(self):
        self.is_old()

    def is_as_before(self):
        self.is_new()


class PairCuts(Pair, Cuts):
    """The same, with two projects that go together."""


class PairBackCuts(Pair, BackCuts):
    pass


class RedisCuts(Redis, Cuts):
    """The same, with data in a volume without a name."""


class RedisBackCuts(Redis, BackCuts):
    pass


class BasedCuts(Based, Cuts):
    """The same, with a database and a cache that go along."""


class BasedBackCuts(Based, BackCuts):
    pass


class FollowedCuts(Followed, Cuts):
    """The same, with the version in the file of variables, for two images."""


class FollowedBackCuts(Followed, BackCuts):
    pass


for bad in (False, True):
    for reboot in (False, True):
        for part in (0, 1):
            name = f"test_{'bad' if bad else 'good'}_version_{'reboot' if reboot else 'killed'}_{part}"
            for kind in (Cuts, BackCuts):
                setattr(kind, name, lambda self, b=bad, r=reboot, p=part: self.every_point(b, r, p))
    for seed in range(4):
        for kind in (Cuts, BackCuts):
            setattr(kind, f"test_{'bad' if bad else 'good'}_version_two_cuts_{seed}", lambda self, b=bad, s=seed: self.two_cuts(b, s))
